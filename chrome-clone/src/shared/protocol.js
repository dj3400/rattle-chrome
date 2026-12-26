'use strict';

// IPC channel names shared by the main process, preloads and (indirectly) pages.
module.exports = {
  SHELL_STATE: 'shell:state',
  SHELL_COMMAND: 'shell:command',
  SHELL_READY: 'shell:ready',
  SHELL_SUGGEST: 'shell:suggest',
  SHELL_REMOTE_SUGGEST: 'shell:remote-suggest',
  SHELL_OVERLAY: 'shell:overlay',
  SHELL_THUMBNAIL: 'shell:thumbnail',
  SHELL_PERMISSION_DECISION: 'shell:permission-decision',
  SHELL_DANGER_DECISION: 'shell:danger-decision',

  TAB_USER_INPUT: 'tab:user-input',
  FIND_COMMAND: 'find:command',
  FIND_RESULT: 'find:result',

  INTERNAL_BOOTSTRAP: 'internal:bootstrap',
  INTERNAL_DATA: 'internal:data',
  INTERNAL_ACTION: 'internal:action',
  INTERNAL_OPEN: 'internal:open',
};
