"""Interactive helper: confirm the Castlabs EVS account and production-sign the build.

Run from a console (or via scripts/finish-evs-signup.ps1) so the confirmation code
can be typed privately. The code, account name and password never go into the chat
transcript; the account details are read from the local credentials file written at
signup time.
"""

import getpass
import ipaddress
import json
import os
import socket
import ssl
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

# The VM's system DNS is intermittent (Cognito/GitHub lookups randomly fail
# with EndpointConnectionError). Resolve hostnames through DNS-over-HTTPS to
# fixed resolver IPs instead, keeping normal TLS hostname verification.
_RESOLVER_IPS = {'cloudflare-dns.com': '1.1.1.1', 'dns.google': '8.8.8.8'}
_orig_getaddrinfo = socket.getaddrinfo
_dns_cache = {}


def _is_ip_literal(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _doh_lookup(host):
    if host in _dns_cache:
        return _dns_cache[host]
    for resolver_host in ('cloudflare-dns.com', 'dns.google'):
        try:
            path = '/dns-query' if resolver_host == 'cloudflare-dns.com' else '/resolve'
            url = f'https://{resolver_host}{path}?name={urllib.parse.quote(host)}&type=A'
            req = urllib.request.Request(url, headers={'Accept': 'application/dns-json'})
            with urllib.request.urlopen(req, timeout=8) as response:
                data = json.loads(response.read().decode('utf-8'))
            ips = []
            for answer in data.get('Answer', []):
                if answer.get('type') == 1:
                    value = str(answer.get('data', ''))
                    if value and _is_ip_literal(value):
                        ips.append(value)
            if ips:
                _dns_cache[host] = ips
                return ips
        except Exception:
            continue
    return []


def _patched_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    if host is None:
        return _orig_getaddrinfo(host, port, family, type, proto, flags)
    name = host.decode('ascii', 'ignore') if isinstance(host, (bytes, bytearray)) else str(host)
    if name in _RESOLVER_IPS:
        ips = [_RESOLVER_IPS[name]]
    elif _is_ip_literal(name) or name in ('localhost',):
        return _orig_getaddrinfo(host, port, family, type, proto, flags)
    else:
        ips = _doh_lookup(name)
        if not ips:
            return _orig_getaddrinfo(host, port, family, type, proto, flags)
    results = []
    try:
        numeric_port = int(port)
    except (TypeError, ValueError):
        numeric_port = 0
    socktype = type or socket.SOCK_STREAM
    protocol = proto or (socket.IPPROTO_TCP if socktype == socket.SOCK_STREAM else 0)
    for ip in ips:
        if ':' in ip:
            sockaddr = (ip, numeric_port, 0, 0)
            fam = socket.AF_INET6
        else:
            sockaddr = (ip, numeric_port)
            fam = socket.AF_INET
        results.append((fam, socktype, protocol, '', sockaddr))
    return results


socket.getaddrinfo = _patched_getaddrinfo

ROOT = Path(__file__).resolve().parent.parent
PKG_DIR = ROOT / 'dist' / 'Rattle Chrome-win32-x64'
EXE = PKG_DIR / 'Rattle Chrome.exe'
CREDS = Path(os.environ['APPDATA']) / 'Rattle Chrome' / 'evs-account.txt'


def read_creds():
    vals = {}
    for line in CREDS.read_text(encoding='utf-8').splitlines():
        if ': ' in line:
            k, v = line.split(': ', 1)
            vals[k.strip()] = v.strip()
    return vals['account'], vals['password']


def run(args, timeout=None, env=None):
    return subprocess.run(args, timeout=timeout, env=env)


def main():
    if not EXE.exists():
        print(f'Packaged build not found: {EXE}')
        return 1
    if not CREDS.exists():
        print(f'EVS account credentials not found: {CREDS}')
        return 1
    account, password = read_creds()
    print('Castlabs EVS production signing for Rattle Chrome')
    print(f'Account: {account}')
    print('')

    sign_only = '--sign-only' in sys.argv[1:]
    confirmed = sign_only
    if not sign_only:
        env_code = os.environ.get('EVS_CONFIRM_CODE', '').strip()
        max_attempts = 1 if env_code else 3
        for attempt in range(1, max_attempts + 1):
            code = env_code if env_code else getpass.getpass('Paste the confirmation code from the Castlabs email (hidden), then press Enter: ').strip()
            if not code:
                print('No code entered.')
                continue
            print(f'Confirming account (attempt {attempt})...')
            rc = run([
                sys.executable, '-m', 'castlabs_evs.account', 'confirm-signup',
                '-A', account, '-P', password, '-C', code,
            ])
            if rc.returncode == 0:
                confirmed = True
                break
            print('Confirmation failed. Check the code and try again.')
    if not confirmed:
        print('Account confirmation did not complete.')
        return 1
    print('Requesting production VMP signature (upload can take a few minutes)...')

    signed = False
    # Force a single presigned PUT instead of boto3 multipart signing: the
    # machine clock is skewed relative to AWS, so local SigV4 multipart requests
    # fail with RequestTimeTooSkewed. The broker-issued presigned URL is signed
    # with server time and does not depend on the local clock.
    sign_env = os.environ.copy()
    sign_env['EVS_MULTIPART_THRESHOLD'] = '500'
    for attempt in range(1, 4):
        rc = run([
            sys.executable, '-m', 'castlabs_evs.vmp', 'sign-pkg',
            '-A', account, '-P', password,
            '--connect-timeout', '30', '--upload-timeout', '600', '--sign-timeout', '300',
            str(PKG_DIR),
        ], env=sign_env)
        if rc.returncode == 0:
            signed = True
            break
        print(f'Signing attempt {attempt} failed; retrying in 3 seconds...')
        time.sleep(3)
    if not signed:
        print('EVS signing failed. Check your network connection and run this helper again.')
        return 1

    print('Verifying signature...')
    verify = run([sys.executable, '-m', 'castlabs_evs.vmp', 'verify-pkg', str(PKG_DIR)])
    if verify.returncode != 0:
        print('Signature verification failed.')
        return 1

    print('Signature verified! Restarting Rattle Chrome...')
    # Ask the app to close first so it can flush cookies/session data, then
    # wait for Chromium's cookie store to finish writing before relaunching.
    # Only force-kill if a graceful close did not complete in time.
    def app_running():
        try:
            out = subprocess.run(
                ['tasklist', '/FI', 'IMAGENAME eq Rattle Chrome.exe', '/NH'],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors='ignore',
            ).stdout
            return 'Rattle Chrome.exe' in out
        except Exception:
            return False

    subprocess.run(['taskkill', '/IM', 'Rattle Chrome.exe'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.time() + 10.0
    while time.time() < deadline and app_running():
        time.sleep(0.25)
    if app_running():
        subprocess.run(['taskkill', '/IM', 'Rattle Chrome.exe', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        force_deadline = time.time() + 3.0
        while time.time() < force_deadline and app_running():
            time.sleep(0.2)
    time.sleep(0.5)
    flags = getattr(subprocess, 'DETACHED_PROCESS', 0) | getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)
    # Never inherit ELECTRON_RUN_AS_NODE: if this helper is launched from a
    # shell that set it, the packaged browser would start as plain Node and
    # exit immediately with "bad option" instead of opening a window.
    launch_env = os.environ.copy()
    launch_env.pop('ELECTRON_RUN_AS_NODE', None)
    subprocess.Popen([str(EXE)], cwd=str(PKG_DIR), env=launch_env, creationflags=flags)
    print('')
    print('SUCCESS: Rattle Chrome is production-VMP signed and has been reopened.')
    print('Netflix playback should now pass the licence/device check. You can close this window.')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print('\nCancelled.')
        sys.exit(1)
    except Exception as exc:
        print(f'ERROR: {type(exc).__name__}: {exc}')
        sys.exit(1)
