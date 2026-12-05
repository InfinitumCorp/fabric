// Prints a fresh 512-bit master key (base64url). Put it in your secret store, never in git.
import { randomBytes } from 'node:crypto';
console.log(randomBytes(64).toString('base64url'));
