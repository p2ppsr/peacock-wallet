import { useContext } from 'react';
import { WalletContext } from '../../WalletContext';
import { permissionActionColors } from '../Theme';
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Typography,
} from '@mui/material';

export function WalletLocationRecoveryHandler() {
  const { locationRecovery } = useContext(WalletContext);
  return locationRecovery ? <WalletLocationRecovery {...locationRecovery} /> : null;
}

export function WalletLocationRecovery({
  url,
  onDecision,
}: {
  url: string;
  onDecision: (agreed: boolean) => void;
}) {
  return (
    <Dialog
      open
      sx={permissionActionColors}
      maxWidth="xs"
      fullWidth
      onClose={() => onDecision(false)}
      aria-labelledby="location-recovery-title"
      aria-describedby="location-recovery-details"
    >
      <DialogTitle id="location-recovery-title">Reconnect your wallet?</DialogTitle>
      <DialogContent id="location-recovery-details">
        <DialogContentText>
          Your device and your provider disagree about where to save new activity.
        </DialogContentText>
        <Typography sx={{ my: 2, overflowWrap: 'anywhere' }} fontWeight={600}>
          {url}
        </Typography>
        <DialogContentText>
          Only continue if you recognize this provider. Peacock will save new activity there and
          keep this device as a backup. No payment will be sent.
        </DialogContentText>
      </DialogContent>
      <DialogActions
        disableSpacing
        sx={{
          p: 2,
          flexWrap: 'wrap',
          gap: 1,
          '& button': { minHeight: 44, width: { xs: '100%', sm: 'auto' } },
        }}
      >
        <Button autoFocus variant="outlined" onClick={() => onDecision(false)}>
          Not now
        </Button>
        <Button variant="contained" onClick={() => onDecision(true)}>
          Sync and reconnect
        </Button>
      </DialogActions>
    </Dialog>
  );
}
