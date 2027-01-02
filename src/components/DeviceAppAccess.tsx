import { useEffect, useState } from 'react'
import { Button, Stack, Typography } from '@mui/material'
import { isAppPaused, setAppPaused } from '../deviceAppAccess'

interface Props { origin: string, onPause?: () => void }

export function DeviceAppAccess({ origin, onPause }: Props) {
  const [paused, setPaused] = useState<boolean | undefined>()
  const [message, setMessage] = useState('')
  useEffect(() => {
    try {
      setPaused(isAppPaused(localStorage, origin))
      setMessage('')
    } catch {
      setPaused(undefined)
      setMessage('Couldn’t read the access setting on this device.')
    }
  }, [origin])
  const toggle = () => {
    try {
      setAppPaused(localStorage, origin, !paused)
      if (!paused) onPause?.()
      setPaused(!paused)
      setMessage(paused ? 'Requests can reach this wallet again.' : 'New requests from this app are paused across all profiles and networks here.')
    } catch {
      setMessage('Couldn’t save the change. Check this device’s storage and try again.')
    }
  }
  return <Stack spacing={0.5} alignItems="flex-start">
    <Typography variant="subtitle1">Access on this device</Typography>
    <Typography variant="body2" color="text.secondary">Pause new requests from this app across all profiles and networks on this device for free. Existing requests can finish. Saved access on other devices stays available.</Typography>
    <Button variant="outlined" onClick={toggle} disabled={paused === undefined}>{paused ? 'Resume on this device' : 'Pause on this device'}</Button>
    {message && <Typography role="status" variant="caption">{message}</Typography>}
  </Stack>
}
