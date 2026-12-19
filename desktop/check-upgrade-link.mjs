// build.rs runs this to check that PEARTUBE_UPGRADE_LINK names a Pear drive. It exits 1
// without printing: the link and the parser's errors can hold private paths.
import pearLink from 'pear-link'

function namesDrive(link) {
  try {
    return Boolean(pearLink.parse(link).drive.key)
  } catch {
    return false
  }
}

process.exitCode = namesDrive(process.env.PEARTUBE_UPGRADE_LINK) ? 0 : 1
