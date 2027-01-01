import { useEffect, useSyncExternalStore } from 'react'
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material'
import type { EcpmSession } from './ecpmSession'

export function EcpmPrompt({ session, onFocusRequested }: {
  session: EcpmSession
  onFocusRequested(): Promise<void>
}) {
  const pending = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const request = pending?.request

  useEffect(() => {
    if (pending) void onFocusRequested().catch(() => pending.answer(false))
  }, [pending, onFocusRequested])

  if (!pending || !request) return null
  return (
    <Dialog open onClose={() => pending.answer(false)} fullWidth maxWidth="sm">
      <DialogTitle>Use a protected wallet key?</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2} sx={{ overflowWrap: 'anywhere' }}>
          <Typography>{request.originator} wants to {request.operation === 'apply' ? 'mask' : 'unmask'} data for {request.logicalProtocolID}.</Typography>
          <Typography variant="body2">{request.privilegedReason}</Typography>
          <Typography variant="body2">This approves one request and still requires your wallet’s unlock check. It gives no permission to pay.</Typography>
          <details>
            <summary>Technical details</summary>
            <Typography variant="body2">Key ID {request.keyID}</Typography>
            <Typography variant="body2">Counterparty {request.counterparty}</Typography>
            <Typography variant="body2">Point {request.point}</Typography>
          </details>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => pending.answer(false)}>Don’t allow</Button>
        <Button variant="contained" onClick={() => pending.answer(true)}>Allow once</Button>
      </DialogActions>
    </Dialog>
  )
}
