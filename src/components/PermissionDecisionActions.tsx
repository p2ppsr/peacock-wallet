import { Box, Button, DialogActions, Typography } from '@mui/material'
import { permissionActionColors } from './Theme'

type PermissionDecisionActionsProps = {
  id: string
  onDeny: () => void
  onAllow: () => void
  onSave: (button: HTMLButtonElement) => void
  busy?: boolean
  denyLabel?: string
  allowLabel?: string
  allowId?: string
  saveId?: string
  saveUnavailable?: string
  note?: string
}

export const permissionActionGrid = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
  gap: 1.5
} as const

export const permissionButton = {
  minWidth: 0,
  minHeight: 44,
  borderRadius: '12px',
  px: 1.5,
  lineHeight: 1.4,
  py: 1,
  whiteSpace: 'normal',
  overflowWrap: 'normal',
  wordBreak: 'normal'
} as const

export function PermissionDecisionActions({
  id, onDeny, onAllow, onSave, busy, denyLabel = 'Don’t allow', allowLabel = 'Allow once',
  allowId = `${id}-allow`, saveId = `${id}-save`, saveUnavailable, note
}: PermissionDecisionActionsProps) {
  return (
    <DialogActions disableSpacing aria-busy={busy || undefined} sx={{ ...permissionActionColors, display: 'block', flexShrink: 0, p: 0.5, borderTop: 'none' }}>
      {note && <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>{note}</Typography>}
      <Box sx={permissionActionGrid}>
        <Button variant="outlined" disabled={busy} onClick={onDeny} sx={permissionButton}
          data-testid={`${id}-deny`} data-proofrun={`${id}-deny`}>
          {denyLabel}
        </Button>
        <Button variant="contained" disabled={busy} onClick={onAllow} sx={permissionButton}
          data-testid={allowId} data-proofrun={allowId}>
          {allowLabel}
        </Button>
      </Box>
      {saveUnavailable ? (
        <Typography role="status" variant="body2" color="text.secondary" textAlign="center" sx={{ mt: 1 }}>
          {saveUnavailable}
        </Typography>
      ) : (
        <Button fullWidth variant="text" disabled={busy} onClick={event => onSave(event.currentTarget)} sx={{
          ...permissionButton, mt: 0.5, px: 1,
          '&.MuiButton-text:not(.Mui-disabled)': { color: 'text.secondary', textDecoration: 'underline' }
        }}
          data-testid={saveId} data-proofrun={saveId}>
          Save for future requests…
        </Button>
      )}
    </DialogActions>
  )
}
