// Seal or open one file with inf512-v1 (AES-256-XTS + HMAC-SHA-512), e.g. a stray plaintext
// state file or an old database copy. The key comes from FABRIC_MASTER_KEY, never from argv.
//   FABRIC_MASTER_KEY=... node tools/inf512-file.mjs seal|open <in> <out>
import fs from 'node:fs';
import { masterFromEnv } from '../server/keys.js';
import { sealFile, openFile } from '../server/inf512-xts.js';

const [cmd, input, output] = process.argv.slice(2);
const master = await masterFromEnv();
if (!master || !['seal', 'open'].includes(cmd) || !input || !output) {
  console.error('usage: FABRIC_MASTER_KEY=<64 bytes base64url> node tools/inf512-file.mjs seal|open <in> <out>');
  process.exit(2);
}
const info = `inf512-v1|fabric|file|${output.replace(/\.inf5$/, '').split(/[\/]/).pop()}`;
const src = fs.readFileSync(input);
fs.writeFileSync(output, cmd === 'seal' ? sealFile(master, info, src) : openFile(master, info, src), { mode: 0o600 });
console.log(`${cmd}ed ${input} -> ${output}`);
