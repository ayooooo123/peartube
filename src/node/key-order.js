// Calls on one key, one after another in request order: a follow and an unfollow of a channel, or
// an add and a removal of a metadata channel. A follow sent while an unfollow cleans up starts once
// that cleanup ended, or the cleanup's topic leave and wakeup destroy undo it; an unfollow sent
// after that follow starts once the follow ended, or it finds nothing to remove and the follow then
// subscribes the channel the user unfollowed last. A call with none before it on its key starts at
// once, so what it changes before its first await is changed before the next call runs.
export function createKeyOrder() {
  const tails = new Map()
  return (key, fn) => {
    const before = tails.get(key)
    const run = before ? before.then(fn) : fn()
    const tail = run.then(
      () => {},
      () => {}
    )
    tails.set(key, tail)
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return run
  }
}
