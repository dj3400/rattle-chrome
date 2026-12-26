'use strict';

// Safe arithmetic evaluator for the omnibox calculator entity (Chrome shows
// "= result" for typed expressions like `2+2` or `sqrt(16)+1`). No eval():
// a tokenizer plus shunting-yard over + - * / % ^ parentheses and sqrt().

const FUNCTION_NAMES = new Set(['sqrt']);

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') { i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      let seenDot = false;
      while (j < text.length && /[0-9.]/.test(text[j])) {
        if (text[j] === '.') { if (seenDot) return null; seenDot = true; }
        j += 1;
      }
      const value = Number(text.slice(i, j));
      if (!Number.isFinite(value)) return null;
      tokens.push({ type: 'num', value });
      i = j;
      continue;
    }
    if (/[a-z]/i.test(ch)) {
      let j = i;
      while (j < text.length && /[a-z]/i.test(text[j])) j += 1;
      const name = text.slice(i, j).toLowerCase();
      if (!FUNCTION_NAMES.has(name)) return null;
      tokens.push({ type: 'fn', value: name });
      i = j;
      continue;
    }
    if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ type: ch });
      i += 1;
      continue;
    }
    if (ch === 'x' || ch === '×') { tokens.push({ type: '*' }); i += 1; continue; }
    if (ch === '÷') { tokens.push({ type: '/' }); i += 1; continue; }
    return null;
  }
  return tokens;
}

const PRECEDENCE = { '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, '^': 3, 'u-': 4 };
const RIGHT_ASSOC = new Set(['^', 'u-']);

function toRpn(tokens) {
  const out = [];
  const stack = [];
  let expectOperand = true;
  for (const token of tokens) {
    if (token.type === 'num') {
      if (!expectOperand) return null;
      out.push(token);
      expectOperand = false;
    } else if (token.type === 'fn') {
      if (!expectOperand) return null;
      stack.push(token);
    } else if (token.type === '(') {
      if (!expectOperand) return null;
      stack.push(token);
      expectOperand = true;
    } else if (token.type === ')') {
      if (expectOperand) return null;
      let found = false;
      while (stack.length) {
        const top = stack.pop();
        if (top.type === '(') { found = true; break; }
        out.push(top);
      }
      if (!found) return null;
      const fn = stack[stack.length - 1];
      if (fn && fn.type === 'fn') out.push(stack.pop());
      expectOperand = false;
    } else if (token.type === '+' || token.type === '-') {
      if (expectOperand) {
        if (token.type === '-') stack.push({ type: 'u-' });
        // unary plus is a no-op
        continue;
      }
      pushOperator(token.type);
      expectOperand = true;
    } else if (token.type === '*' || token.type === '/' || token.type === '%' || token.type === '^') {
      if (expectOperand) return null;
      pushOperator(token.type);
      expectOperand = true;
    } else {
      return null;
    }
  }
  if (expectOperand) return null;
  while (stack.length) {
    const top = stack.pop();
    if (top.type === '(' || top.type === 'fn') return null;
    out.push(top);
  }
  return out;

  function pushOperator(op) {
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.type === 'fn') { out.push(stack.pop()); continue; }
      if (!PRECEDENCE[top.type]) break;
      const shouldPop = PRECEDENCE[top.type] > PRECEDENCE[op]
        || (PRECEDENCE[top.type] === PRECEDENCE[op] && !RIGHT_ASSOC.has(op));
      if (!shouldPop) break;
      out.push(stack.pop());
    }
    stack.push({ type: op });
  }
}

function evalRpn(rpn) {
  const stack = [];
  for (const token of rpn) {
    if (token.type === 'num') stack.push(token.value);
    else if (token.type === 'fn') {
      if (!stack.length) return null;
      const a = stack.pop();
      if (token.value === 'sqrt') { if (a < 0) return null; stack.push(Math.sqrt(a)); }
    } else if (token.type === 'u-') {
      if (!stack.length) return null;
      stack.push(-stack.pop());
    } else {
      if (stack.length < 2) return null;
      const b = stack.pop();
      const a = stack.pop();
      switch (token.type) {
        case '+': stack.push(a + b); break;
        case '-': stack.push(a - b); break;
        case '*': stack.push(a * b); break;
        case '/': if (b === 0) return null; stack.push(a / b); break;
        case '%': if (b === 0) return null; stack.push(a % b); break;
        case '^': stack.push(Math.pow(a, b)); break;
        default: return null;
      }
    }
    if (!Number.isFinite(stack[stack.length - 1])) return null;
  }
  return stack.length === 1 ? stack[0] : null;
}

function formatResult(value) {
  if (!Number.isFinite(value)) return null;
  // Trim floating point noise (0.1+0.2) while keeping useful precision.
  const cleaned = Math.round(value * 1e10) / 1e10;
  return String(cleaned);
}

// Returns the formatted result string, or null when the text is not a
// complete arithmetic expression (plain numbers and text do not qualify).
function evaluateExpression(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw || raw.length > 120) return null;
  if (!/[+\-*/%^()]/.test(raw) && !/sqrt/i.test(raw)) return null;
  // Chrome also accepts implicit multiplication like `2(3+4)`; support the
  // common shapes by inserting * between number/) and number/(/sqrt.
  const normalized = raw
    .replace(/÷/g, '/')
    .replace(/×/g, '*')
    .replace(/(\d)\s*\(/g, '$1*(')
    .replace(/\)\s*\(/g, ')*(')
    .replace(/\)\s*(sqrt|\d)/gi, ')*$1')
    .replace(/(\d)\s*(sqrt)/gi, '$1*$2');
  const tokens = tokenize(normalized);
  if (!tokens || !tokens.length) return null;
  const rpn = toRpn(tokens);
  if (!rpn) return null;
  const value = evalRpn(rpn);
  if (value === null) return null;
  return formatResult(value);
}

module.exports = { evaluateExpression };
