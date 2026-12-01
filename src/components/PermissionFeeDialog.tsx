import { useContext, useEffect, useSyncExternalStore } from 'react'
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material'
import { WalletContext } from '../WalletContext'
import { currentFeeDecision, subscribeFeeDecision } from '../permissionFeeConsent'

export function PermissionFeeDialog() {
  const wallet = useContext(WalletContext)
  const manager = wallet.managers.permissionsManager
  const pending = useSyncExternalStore(subscribeFeeDecision, currentFeeDecision, (): null => null)
  useEffect(() => () => {
    const request = currentFeeDecision()
    if (request && request.manager === manager) request.decide(false)
  }, [manager])
  useEffect(() => {
    if (pending && pending.manager !== manager) pending.decide(false)
  }, [manager, pending])
  if (!pending || pending.manager !== manager) return null
  const requests = [
    ...wallet.spendingRequests, ...wallet.groupPermissionRequests, ...wallet.protocolRequests,
    ...wallet.basketRequests, ...wallet.certificateRequests, ...wallet.counterpartyPermissionRequests
  ]
  const origin = pending.origin ?? requests.find(r => r.requestID === pending.requestID)?.originator
  return <Dialog open onClose={() => pending.decide(false)} aria-labelledby="access-fee-title">
    <DialogTitle id="access-fee-title">{pending.action} on the network?</DialogTitle>
    <DialogContent><Stack spacing={1}>
      {origin && <Typography sx={{ overflowWrap: 'anywhere' }}>{origin}</Typography>}
      {pending.amount !== undefined && <Typography>Monthly limit: {pending.amount.toLocaleString()} sats</Typography>}
      <Typography>This changes a saved permission. Your wallet may pay transaction and storage fees. The exact charge is unavailable before approval.</Typography>
    </Stack></DialogContent>
    <DialogActions>
      <Button autoFocus onClick={() => pending.decide(false)}>Go back</Button>
      <Button onClick={() => pending.decide(true)}>{pending.action} with possible fees</Button>
    </DialogActions>
  </Dialog>
}
