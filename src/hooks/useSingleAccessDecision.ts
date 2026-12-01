import { useRef, useState } from 'react'
import type { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { toast } from 'react-toastify'
import { PermissionFeeCancelled } from '../permissionFeeConsent'
import { notifyWalletBalanceUpdated } from '../walletBalanceEvents'

/** A once-only grant releases matching waiting requests without creating a saved token. */
export function useSingleAccessDecision(
  manager: WalletPermissionsManager | undefined, request: { requestID: string; originator?: string } | undefined,
  advance: (id: string) => void, changedEvent: string
) {
  const active = useRef(false)
  const [busy, setBusy] = useState(false)
  const grant = async (remember: boolean) => {
    if (active.current || !manager || !request) return
    active.current = true
    setBusy(true)
    try {
      await manager.grantPermission({ requestID: request.requestID, ephemeral: !remember })
      if (remember) window.dispatchEvent(new CustomEvent(changedEvent, { detail: { op: 'grant', originator: request.originator } }))
      advance(request.requestID)
    } catch (error) {
      if (error instanceof PermissionFeeCancelled) return
      toast.error(remember ? 'Couldn’t confirm saved access. Check Manage App before trying again.' : 'Couldn’t confirm this request. Open the app and check its status.')
      advance(request.requestID)
    } finally {
      if (remember) notifyWalletBalanceUpdated()
      active.current = false
      setBusy(false)
    }
  }
  return { grant, busy }
}
