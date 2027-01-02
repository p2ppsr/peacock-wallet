import { useContext, useMemo, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography
} from '@mui/material'
import { permissionActionColors } from './Theme'
import { WalletContext } from '../WalletContext'
import {
  prepareWalletEnvironmentSwitch,
  resolveWalletEnvironment,
  type WalletEnvironmentName
} from '../config'

type NetworkEnvironmentSelectorProps = {
  compact?: boolean
  disabled?: boolean
}

const ENVIRONMENT_OPTIONS: WalletEnvironmentName[] = ['mainnet', 'teratestnet']

const environmentLabel = (name: WalletEnvironmentName): string =>
  name === 'mainnet' ? 'Mainnet' : 'TerraTestNet'

export default function NetworkEnvironmentSelector({
  compact = false,
  disabled = false
}: NetworkEnvironmentSelectorProps) {
  const { environment } = useContext(WalletContext)
  const [pendingEnvironment, setPendingEnvironment] = useState<WalletEnvironmentName | null>(null)
  const [switchError, setSwitchError] = useState('')
  const pending = useMemo(
    () => (pendingEnvironment ? resolveWalletEnvironment(pendingEnvironment) : null),
    [pendingEnvironment]
  )

  const switchEnvironment = () => {
    if (!pendingEnvironment || pendingEnvironment === environment.name) {
      setPendingEnvironment(null)
      return
    }
    try {
      prepareWalletEnvironmentSwitch(pendingEnvironment)
      window.location.reload()
    } catch (error) {
      setPendingEnvironment(null)
      setSwitchError((error as Error)?.message || 'Unable to switch wallet environment.')
    }
  }

  return (
    <Box data-testid="wallet-environment-selector">
      {!compact && (
        <>
          <Typography variant="h4" sx={{ mb: 0.5 }}>
            Network & services
          </Typography>
          <Typography variant="body2" color="textSecondary" sx={{ mb: 1.5 }}>
            Choose the Bitcoin network Peacock uses for Wallet Storage, Message Box, transaction broadcast,
            and overlay discovery.
          </Typography>
        </>
      )}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
        {ENVIRONMENT_OPTIONS.map((name) => {
          const selected = environment.name === name
          return (
            <Button
              key={name}
              variant={selected ? 'contained' : 'outlined'}
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => {
                if (!selected) setPendingEnvironment(name)
              }}
              fullWidth
            >
              {environmentLabel(name)}
              {compact && (name === 'mainnet' ? ' · Real funds' : ' · Test funds only')}
            </Button>
          )
        })}
      </Stack>
      {!compact && (
        <Alert
          variant="outlined"
          severity={environment.name === 'mainnet' ? 'info' : 'warning'}
          sx={{ mt: 1.5 }}
        >
          {environment.name === 'mainnet'
            ? 'Mainnet is active. Transactions can spend coins with real value.'
            : 'TerraTestNet is active. Peacock is using the isolated staging service stack and TTN coins have no mainnet value.'}
        </Alert>
      )}
      {switchError && (
        <Alert severity="error" sx={{ mt: 1.5 }}>
          {switchError}
        </Alert>
      )}

      <Dialog
        open={Boolean(pending)}
        onClose={() => setPendingEnvironment(null)}
        fullWidth
        maxWidth="sm"
        sx={{
          ...permissionActionColors,
          '& .MuiDialog-paper': { overflowWrap: 'anywhere' },
          '& .MuiDialogContent-root': { minHeight: '4em' },
          '& .MuiDialogActions-root': { p: 1.5 },
          '& .MuiButton-root': { minHeight: 44, whiteSpace: 'normal' }
        }}
      >
        <DialogTitle>Switch to {pending ? environmentLabel(pending.name) : ''}?</DialogTitle>
        <DialogContent dividers>
          <Typography fontWeight={600} sx={{ mb: 2 }}>
            {pending?.name === 'mainnet' ? 'Mainnet uses real funds.' : 'TerraTestNet uses test funds only.'}
          </Typography>
          <Typography>
            Peacock will reload and clear pending app connections. Your wallets and balances stay separate.
            You may need to create or open a wallet on the other network.
          </Typography>
        </DialogContent>
        <DialogActions disableSpacing sx={{ flexDirection: { xs: 'column', sm: 'row' }, gap: 1 }}>
          <Button variant="outlined" onClick={() => setPendingEnvironment(null)}>
            Cancel
          </Button>
          <Button
            variant="contained"
            color={pending?.name === 'mainnet' ? 'error' : 'primary'}
            onClick={switchEnvironment}
          >
            Switch
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
