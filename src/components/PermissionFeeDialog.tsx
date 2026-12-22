import { useContext, useEffect, useSyncExternalStore } from 'react'
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material'
import { permissionActionColors } from './Theme'
import { permissionButton } from './PermissionDecisionActions'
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
  return <Dialog open onClose={() => pending.decide(false)} aria-labelledby="access-fee-title"
    aria-describedby="access-fee-details" fullWidth maxWidth="xs"
    sx={{ '& .MuiDialog-paper': { m: 1.5, width: 'calc(100% - 24px)', maxHeight: 'calc(100% - 24px)' } }}>
    <DialogTitle id="access-fee-title" sx={{ py: 1.5, lineHeight: 1.25 }}>{pending.action === 'Save access' ? 'Save for future requests?' : pending.action + '?'}</DialogTitle>
    <DialogContent id="access-fee-details" sx={{ flex: '0 0 auto', overflow: 'visible' }}><Stack spacing={1} pt={1.5}>
      {origin && <Typography sx={{ overflowWrap: 'anywhere' }}>{origin}</Typography>}
      {pending.amount !== undefined && <Typography>The app can spend up to {pending.amount.toLocaleString()} {wallet.environment.chain === 'ttn' ? 'test sats' : 'sats'} each month.</Typography>}
      {pending.count && pending.count > 1
        ? <Typography>Saving {pending.count} permissions can take several transactions. Network and storage fees may apply to each. The total is unavailable.</Typography>
        : <Typography>Network and storage fees may apply. The exact fee is unavailable.</Typography>}
    </Stack></DialogContent>
    <DialogActions sx={{ ...permissionActionColors, px: 2, py: 1.5,
      '& .MuiButton-root': { ...permissionButton, flex: '1 1 max-content', maxWidth: '100%' } }}>
      <Button variant="outlined" onClick={() => pending.decide(false)}>Go back</Button>
      <Button variant="contained" onClick={() => pending.decide(true)}>{pending.action} with possible fees</Button>
    </DialogActions>
  </Dialog>
}
