import { createHash, createPublicKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const firefoxId = 'lmbridge-ff@dev.lmbridge'
export const hostName = 'dev.lmbridge.host'
export async function chromeKey(file = new URL('./chromium-development-key.txt', import.meta.url)) {
  const contents = (await readFile(file, 'utf8')).trim()
  const key = contents.startsWith('-----BEGIN')
    ? createPublicKey(contents)
    : createPublicKey({ key: Buffer.from(contents.replace(/\s/g, ''), 'base64'), type: 'spki', format: 'der' })
  return key.export({ type: 'spki', format: 'der' }).toString('base64')
}
export function chromeId(key) {
  return [...createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)]
    .map(hex => String.fromCharCode(97 + Number.parseInt(hex, 16))).join('')
}
export const simpleHostName = 'dev.lmbridge.simple'
