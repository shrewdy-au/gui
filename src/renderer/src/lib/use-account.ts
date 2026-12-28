import { useEffect, useState } from 'react'
import type { AccountState } from '../../../shared/account'
import { gui } from './api'

/** Whether Gui has an account service and a saved session; null until main answers. */
export function useAccount() {
  const [state, setState] = useState<AccountState | null>(null)
  useEffect(() => {
    let live = true
    const off = gui.onAccount(setState)
    void gui
      .getAccount()
      .then((value) => {
        if (live) setState(value)
      })
      .catch(() => undefined)
    return () => {
      live = false
      off()
    }
  }, [])
  return state
}
