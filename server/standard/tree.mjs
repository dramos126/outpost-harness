/**
 * `read` over a working tree. Listing the files is the caller's, so nothing here starts a
 * process.
 */
import fs from 'node:fs'
import path from 'node:path'

/**
 * A link that leaves the tree reads as absent: the checker runs on the host against checkouts a
 * session writes, and a finding quotes what it read.
 */
export function workingTreeReader(root) {
  return (file) => {
    try {
      const real = fs.realpathSync(path.join(root, file))
      if (!real.startsWith(fs.realpathSync(root) + path.sep)) return null
      return fs.readFileSync(real, 'utf8')
    } catch {
      return null
    }
  }
}
