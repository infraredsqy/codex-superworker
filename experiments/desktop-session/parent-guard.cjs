// Loaded only by the two stdio servers in the lab copy. On Windows an
// inherited pipe can outlive app-server, so EOF alone may never arrive.
if (process.platform === 'win32') {
  const owner = process.ppid
  setInterval(() => {
    try {
      process.kill(owner, 0) // existence check, no signal delivered
    } catch (error) {
      if (error.code === 'ESRCH') process.exit(0)
    }
  }, 1000).unref()
}
