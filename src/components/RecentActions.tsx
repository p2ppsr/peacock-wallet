import { FC } from 'react'
import { Alert, Typography, Button, Box, IconButton, Stack, Tooltip } from '@mui/material'
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded'
import type { WalletAction } from '@bsv/sdk'
import Action from './Action'
import AppLogo from './AppLogo'

interface RecentActionsProps {
  loading: boolean
  error?: string
  appActions: WalletAction[]
  onLoadMore: () => void
  onRefresh: () => void
  allActionsShown?: boolean
}

const RecentActions: FC<RecentActionsProps> = ({
  loading, error, appActions, onLoadMore, onRefresh, allActionsShown,
}) => (
  <Box pt={2}>
    <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} mb={1}>
      <Typography variant="h3" sx={{ overflowWrap: 'anywhere' }}>Recent Actions</Typography>
      <Tooltip title={loading ? 'Refreshing activity…' : 'Refresh activity'}>
        <span>
          <IconButton
            aria-label="Refresh recent actions"
            onClick={onRefresh}
            disabled={loading}
            sx={{ minWidth: 44, minHeight: 44 }}
          >
            <RefreshRoundedIcon />
          </IconButton>
        </span>
      </Tooltip>
    </Stack>
    {error && <Alert severity="warning" sx={{ mb: 2 }}>{error}</Alert>}
    {appActions.map((action, idx) => (
      <Action
        key={action.txid || `action-${idx}`}
        txid={action.txid}
        description={action.description}
        amount={action.satoshis}
        inputs={action.inputs}
        outputs={action.outputs}
        status={action.status}
        isOutgoing={action.isOutgoing}
      />
    ))}
    {!loading && !error && !appActions.length && (
      <Typography color="text.secondary">No activity with this app yet.</Typography>
    )}
    {loading && (
      <Box role="status" p={2} display="flex" alignItems="center" gap={1}>
        <AppLogo rotate size={32} />Refreshing activity…
      </Box>
    )}
    {!allActionsShown && appActions.length > 0 && (
      <Box textAlign="center" pt={2}>
        <Button disabled={loading} onClick={onLoadMore}>View More Actions</Button>
      </Box>
    )}
  </Box>
)

export default RecentActions
