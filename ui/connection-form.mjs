// Both provider forms use the same lifetime rules for asynchronous operations.
export function connectionForm({ form, test, save, unlock, clear, source, confirmRemoval, run }) {
  let version = 0
  const submit = (op) => {
    if ((op === test || op === save) && !form.reportValidity()) return
    if (op === clear && source() !== 'session' && !confirmRemoval()) return
    return run(op.id, ++version)
  }
  form.onsubmit = (event) => {
    event.preventDefault()
    if (!save.disabled) submit(save)
  }
  for (const button of [test, unlock, clear]) button.onclick = () => submit(button)
  return {
    get version() { return version },
    invalidate() { version++ },
    submit,
  }
}
