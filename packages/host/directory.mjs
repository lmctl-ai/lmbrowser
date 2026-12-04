import { lstat, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

// Walk from the root so each parent is trusted before using a child pathname.
// A sticky shared ancestor such as /tmp protects existing, user-owned children.
export async function trustedDirectory(path, { create, privateLeaf = false }) {
  const chain = []
  for (let dir = path; ; dir = dirname(dir)) {
    chain.unshift(dir)
    if (dir === dirname(dir)) break
  }
  const uid = process.getuid()
  for (const dir of chain) {
    let info
    try {
      info = await lstat(dir)
    } catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error
      try { await mkdir(dir, { mode: 0o700 }) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
      info = await lstat(dir)
    }
    const leaf = dir === path
    if (!info.isDirectory() || (info.uid !== uid && (leaf || info.uid !== 0)) ||
        ((info.mode & 0o022) && (leaf || !(info.mode & 0o1000))) ||
        (leaf && privateLeaf && (info.mode & 0o077))) {
      throw Error('Unsafe directory ownership, permissions or link: ' + dir)
    }
  }
}
