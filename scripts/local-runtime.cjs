/* eslint-disable @typescript-eslint/no-require-imports -- Node preload executes before ESM. */
// Restricted Windows test shells may deny the OS account lookup used by tsx.
const os = require('node:os');
const original = os.userInfo;
os.userInfo = (...args) => {
  try { return original(...args); }
  catch { return { username: 'local-test', uid: -1, gid: -1, homedir: os.tmpdir(), shell: null }; }
};
require('node:module').syncBuiltinESMExports();
