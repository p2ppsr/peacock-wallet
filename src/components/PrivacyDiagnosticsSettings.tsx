import { useEffect, useId, useState } from 'react'
import { Alert, Box, Checkbox, FormControlLabel, Link, Paper, Stack, Typography } from '@mui/material'
import { Link as RouterLink } from 'react-router-dom'
import { openUrl } from '../utils/openUrl'
import {
  DIAGNOSTICS_PREFERENCE_EVENT,
  getDiagnosticsEnabled,
  setDiagnosticsEnabled
} from '../diagnostics'

export const PEACOCK_PRIVACY_POLICY_URL = 'https://docs.google.com/document/d/1A4dnG_WP7JP0Dq-vDK3p1lBylg77k3wGhvZOghaB2SA/edit'

/** Device-local, optional diagnostics consent. Manual feedback remains separate. */
export default function PrivacyDiagnosticsSettings() {
  const [enabled, setEnabled] = useState(getDiagnosticsEnabled)
  const [error, setError] = useState('')
  const descriptionId = useId()
  useEffect(() => {
    const sync = () => setEnabled(getDiagnosticsEnabled())
    window.addEventListener(DIAGNOSTICS_PREFERENCE_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(DIAGNOSTICS_PREFERENCE_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const change = (requested: boolean) => {
    try {
      const accepted = setDiagnosticsEnabled(requested)
      setEnabled(accepted)
      setError(accepted === requested ? '' : 'This device couldn’t save your choice. Automatic diagnostics are off. Try again when device storage is available.')
    } catch {
      setEnabled(getDiagnosticsEnabled())
      setError('Automatic diagnostics are off for this session, but this device couldn’t save your choice. Check the setting after reopening.')
    }
  }

  return <Paper component="section" aria-label="Privacy and diagnostics" elevation={0} sx={{ p: { xs: 2, sm: 3 }, bgcolor: 'background.paper', mb: 4, minWidth: 0, overflowWrap: 'anywhere' }}>
    <Typography component="h2" variant="h4" sx={{ mb: 1 }}>Privacy &amp; diagnostics</Typography>
    <Typography variant="body1" color="text.secondary" sx={{ mb: 1 }}>Help us understand app failures and improve reliability. Sharing is optional and off until you turn it on for this device.</Typography>
    <FormControlLabel sx={{ ml: -1, mr: 0, alignItems: 'flex-start', '& .MuiCheckbox-root': { minWidth: 44, minHeight: 44 }, '& .MuiFormControlLabel-label': { py: 1.25 } }}
      control={<Checkbox checked={enabled} onChange={event => change(event.target.checked)} inputProps={{ 'aria-describedby': descriptionId }} />}
      label="Share diagnostics and crash reports" />
    <Stack id={descriptionId} spacing={1.5} sx={{ mt: 1 }}>
      <Typography variant="body2" color="text.secondary">Reports include the app version, operating system, failure categories, redacted error details and performance timings. A random installation ID links reports from this device. This is not anonymous: Usercom and the services handling the connection can see your IP address.</Typography>
      <Typography variant="body2" color="text.secondary">Reports are filtered to omit wallet identity, keys, recovery phrases, balances, transaction payloads, certificates and message contents. Do not include these details in a feedback report.</Typography>
      <Typography variant="body2" color="text.secondary">Turning this off stops automatic reports and removes reports still queued on this device. It does not remove reports already sent.</Typography>
      <Typography variant="body2" color="text.secondary">You can still choose to send feedback separately. A feedback report contains the text and contact details you choose to submit.</Typography>
    </Stack>
    {error && <Alert severity="warning" sx={{ mt: 2 }}>{error}</Alert>}
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 2 }}>
      <Link href={PEACOCK_PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer" onClick={event => { event.preventDefault(); void openUrl(PEACOCK_PRIVACY_POLICY_URL) }} sx={{ minHeight: 44, display: 'inline-flex', alignItems: 'center', mr: 2 }}>Privacy information</Link>
      <Link component={RouterLink} to="/dashboard/feedback" sx={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>Send feedback</Link>
    </Box>
  </Paper>
}
