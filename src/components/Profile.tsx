import { useState } from 'react'
import AmountDisplay from './AmountDisplay'
import { Box, IconButton, Skeleton, Stack, Tooltip, Typography } from '@mui/material'
import { useAccountBalance } from '../hooks/useAccountBalance'
import { RefreshRounded, VisibilityOffRounded, VisibilityRounded } from '@mui/icons-material'

const Profile = () => {
  const { balance, loading, error, status, refresh, paused, updating, delayed } = useAccountBalance()
  const [balanceVisible, setBalanceVisible] = useState(true)
  const label = updating ? 'Balance'
    : paused || (error && balance !== null) ? 'Last checked balance'
    : delayed ? 'Available now' : 'Available to spend'
  return (
    <Stack alignItems="stretch" spacing={0.5} sx={{ px: 1 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ flexWrap: 'wrap', columnGap: 1 }}>
        <Typography variant="overline" color="text.secondary" fontWeight={700} letterSpacing="0.08em">
          {label}
        </Typography>
        <Box sx={{ display: 'flex' }}>
          <Tooltip title={balanceVisible ? 'Hide balance' : 'Show balance'}>
            <IconButton
              size="small"
              aria-label={balanceVisible ? 'Hide balance' : 'Show balance'}
              onClick={() => setBalanceVisible(visible => !visible)}
            >
              {balanceVisible ? <VisibilityOffRounded fontSize="small" /> : <VisibilityRounded fontSize="small" />}
            </IconButton>
          </Tooltip>
          <Tooltip title="Refresh balance">
            <IconButton size="small" aria-label="Refresh balance" onClick={() => void refresh()} disabled={loading || paused || updating}>
              <RefreshRounded fontSize="small" />
            </IconButton>
          </Tooltip>
        </Box>
      </Stack>
      <Typography color="text.primary" variant="h5" fontWeight={750} aria-live="polite" sx={{ overflowWrap: 'anywhere' }}>
        {balanceVisible
          ? updating ? 'Updating…'
            : balance === null ? loading ? <Skeleton width={120} /> : 'Unavailable'
              : <AmountDisplay abbreviate>{balance}</AmountDisplay>
          : '••••••'}
      </Typography>
      {balanceVisible && (status || error) && <Typography role="status" variant="caption">{status || error}</Typography>}
    </Stack>
  )
}

export default Profile
