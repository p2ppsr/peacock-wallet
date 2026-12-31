/* eslint-disable react/prop-types */
import { useId, useState, useMemo, type FC } from 'react';
import {
  Accordion,
  AccordionSummary,
  AccordionDetails,
  Typography,
  IconButton,
  Snackbar,
  Alert,
  Paper,
  Box,
  useTheme,
} from '@mui/material';
import Grid from '@mui/material/Grid';
import { alpha } from '@mui/material/styles';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import FileCopyIcon from '@mui/icons-material/FileCopy';
import CheckIcon from '@mui/icons-material/Check';
import CallReceivedIcon from '@mui/icons-material/CallReceived';
import CallMadeIcon from '@mui/icons-material/CallMade';
import AmountDisplay from './AmountDisplay';
import type { WalletAction, WalletActionInput, WalletActionOutput } from '@bsv/sdk';

interface ActionProps {
  txid: string;
  description: string;
  amount: string | number;
  inputs?: WalletActionInput[];
  outputs?: WalletActionOutput[];
  status?: WalletAction['status'];
  isOutgoing?: boolean;
  onClick?: () => void;
  isExpanded?: boolean;
}

// A transaction can be recorded before its incoming credit exists. Both
// spent and spendable outputs count as received, never as a live balance.
function activitySummary({ status, txid, isOutgoing, amount, outputs }: Pick<ActionProps, 'status' | 'txid' | 'isOutgoing' | 'amount' | 'outputs'>) {
  // The recorded lifecycle state takes precedence over a projected amount.
  // A positive incoming amount alone cannot establish a successful receipt.
  if (status === 'failed') return {
    label: 'Failed',
    detail: 'This wallet marked the original transaction as failed. Check its record and the recipient before trying another payment.'
  }
  if (status === 'unprocessed') return {
    label: 'Processing',
    detail: 'Refresh activity to check the original transaction. Don’t send again.'
  }
  if (status === 'nosend') return {
    label: 'Held by wallet',
    detail: 'Saved without sending. Check the original action before releasing it or creating another payment.'
  }
  if (status === 'unsigned') return { label: 'Unsigned', detail: 'This record has no signature. Check your wallet before trying again.' }
  if (status === 'nonfinal') return {
    label: 'Not final',
    detail: 'The original transaction is not ready to send. Check its record before trying another payment.'
  }
  if (status === 'sending') return {
    label: 'Sending', detail: 'Your wallet is submitting the original transaction. Check its outcome before paying again.'
  }
  const accepted = (status === 'unproven' || status === 'completed') && /^[a-f0-9]{64}$/i.test(txid)
  if (accepted && isOutgoing) {
    return { label: 'Submitted', detail: 'This record doesn’t show whether the recipient accepted. Check with them before paying again.' }
  }
  if (isOutgoing === false && Number(amount) > 0) {
    const credits = outputs?.filter(output => output.basket === 'default') ?? []
    if (accepted && new Set(credits.map(output => output.outputIndex)).size === credits.length &&
      credits.every(output => Number.isSafeInteger(output.satoshis) && output.satoshis > 0 &&
        Number.isSafeInteger(output.outputIndex) && output.outputIndex >= 0) &&
      credits.reduce((total, output) => total + output.satoshis, 0) === Number(amount)) {
      return { label: 'Credited', credited: true, detail: 'Your wallet received this amount. Check Available to spend for your current balance.' }
    }
    return { label: 'Check receipt', detail: 'Open Payments → Receive and refresh. Check the sender and amount before accepting. Don’t request another payment.' }
  }
  if (accepted && isOutgoing === false) return { label: 'Recorded' }
  return {
    label: 'Check status',
    detail: 'Refresh activity and check with the recipient before paying again.',
  }
}

const Action: FC<ActionProps> = ({
  txid,
  description,
  amount,
  status,
  isOutgoing,
  inputs,
  outputs,
  onClick,
  isExpanded,
}) => {
  const [expanded, setExpanded] = useState<boolean>(isExpanded || false);
  const [copyResult, setCopyResult] = useState<'success' | 'error'>();
  const theme = useTheme();
  const styles = useMemo(() => {
    const isDark = theme.palette.mode === 'dark';
    return {
      detailCard: {
        p: { xs: 2, md: 3 },
        mb: 2,
        borderRadius: 2,
        border: `1px solid ${alpha(theme.palette.primary.main, 0.08)}`,
        backgroundColor: isDark
          ? alpha(theme.palette.background.paper, 0.8)
          : alpha(theme.palette.background.paper, 0.9),
        transition: 'background-color 0.2s ease, box-shadow 0.2s ease',
        '&:hover': {
          boxShadow: theme.shadows[3],
          backgroundColor: isDark
            ? alpha(theme.palette.background.paper, 0.9)
            : alpha(theme.palette.background.paper, 0.98)
        }
      },
      sectionTitle: {
        display: 'flex',
        alignItems: 'center',
        gap: theme.spacing(1.5),
        flexWrap: 'wrap',
        overflowWrap: 'anywhere',
        mb: 1.5
      },
      txidContainer: {
        backgroundColor: isDark
          ? alpha(theme.palette.common.white, 0.08)
          : alpha(theme.palette.primary.main, 0.05),
        borderRadius: 1,
        p: 1.5,
        display: 'flex',
        alignItems: 'center',
        gap: theme.spacing(1),
        flexWrap: 'wrap'
      },
      txid: {
        fontFamily: '"Roboto Mono","SFMono-Regular","Menlo","Monaco","Consolas","Liberation Mono","Courier New",monospace',
        fontSize: { xs: '0.7rem', sm: '0.8rem', md: '0.875rem' },
        lineHeight: 1.5,
        color: theme.palette.text.primary,
        userSelect: 'all',
        wordBreak: 'break-all'
      }
    } as const
  }, [theme]);

  const detailsId = useId();
  const { label, detail, credited } = activitySummary({ txid, amount, status, isOutgoing, outputs })
  const showPlus = isOutgoing === undefined || Boolean(credited)
  // A caller's description isn't evidence of delivery or failure.
  const direction = isOutgoing ? 'Outgoing payment' : isOutgoing === false ? 'Incoming payment' : 'Payment'
  const title = !description?.trim() || /^(?:(?:payment|transaction) )?(?:sent|received|delivered|failed|successful|completed|pending)\b/i.test(description.trim())
    ? direction : description

  const handleExpand = () => {
    if (isExpanded !== undefined) {
      setExpanded(isExpanded);
    } else {
      setExpanded(!expanded);
    }
    if (onClick) {
      onClick();
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(txid);
      setCopyResult('success');
    } catch {
      setCopyResult('error');
    }
  };

  return (
    <Accordion expanded={expanded} onChange={handleExpand}>
      <AccordionSummary
        sx={{ '& .MuiAccordionSummary-content': { minWidth: 0 }, overflowWrap: 'anywhere' }}
        style={{ boxShadow: '0 4px 8px rgba(0, 0, 0, 0.1)' }}
        expandIcon={<ExpandMoreIcon />}
        aria-controls={detailsId}
        id={`${detailsId}-header`}
      >
        <Grid container direction="column">
          <Grid>
            <Typography
              variant="h5"
              sx={{ color: 'text.primary', overflowWrap: 'anywhere' }}
            >
              {title}
            </Typography>
            <Typography variant="body2" color="text.secondary">{label}</Typography>
          </Grid>
          <Grid>
            <Grid container justifyContent="space-between">
              <Grid>
                <Typography variant="h6" sx={{ color: 'text.primary', overflowWrap: 'anywhere' }}>
                  <AmountDisplay readOnly showPlus={showPlus}>{amount}</AmountDisplay>
                </Typography>
              </Grid>
            </Grid>
          </Grid>
        </Grid>
      </AccordionSummary>
      <AccordionDetails>
        <Box sx={{ width: '100%', overflowWrap: 'anywhere' }}>
          <Paper elevation={0} sx={styles.detailCard}>
            {detail && <Typography variant="body2" sx={{ mb: 1 }}>{detail}</Typography>}
            <Typography variant="subtitle1">Recorded amount</Typography>
            <Typography component="div" variant="h6"><AmountDisplay showPlus={showPlus}>{amount}</AmountDisplay></Typography>
            <Typography variant="body2" color="text.secondary">Network fee unavailable from this wallet record.</Typography>
          </Paper>

          {/* Transaction ID Section */}
          <Paper elevation={0} sx={styles.detailCard}>
            <Box sx={styles.sectionTitle}>
              <Typography variant="subtitle1">Transaction ID</Typography>
            </Box>
            <Box sx={styles.txidContainer}>
              <Box component="code" sx={{ ...styles.txid, flex: 1, minWidth: 0 }}>
                {txid || 'Unavailable'}
              </Box>
              <IconButton
                aria-label="Copy transaction ID"
                onClick={handleCopy}
                disabled={!txid || copyResult === 'success'}
                sx={{
                  minWidth: 44,
                  minHeight: 44,
                  flexShrink: 0,
                  backgroundColor: theme.palette.mode === 'dark'
                    ? 'rgba(255, 255, 255, 0.08)'
                    : 'rgba(0, 0, 0, 0.08)',
                  '&:hover': {
                    backgroundColor: theme.palette.mode === 'dark'
                      ? 'rgba(255, 255, 255, 0.12)'
                      : 'rgba(0, 0, 0, 0.12)',
                  }
                }}
              >
                {copyResult === 'success' ? <CheckIcon /> : <FileCopyIcon />}
              </IconButton>
            </Box>
          </Paper>

          {/* Inputs Section */}
          {inputs && inputs.length > 0 && (
            <Paper elevation={0} sx={styles.detailCard}>
              <Box sx={styles.sectionTitle}>
                <CallReceivedIcon color="primary" />
                <Typography variant="h6">Inputs</Typography>
                <Typography variant="body2" color="textSecondary">
                  ({inputs.length})
                </Typography>
              </Box>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                {inputs.map((input, index) => (
                  <Box
                    key={index}
                    sx={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 1,
                      overflowWrap: 'anywhere',
                      alignItems: 'center',
                      p: 2,
                      bgcolor: 'background.paper',
                      border: '1px solid',
                      borderColor: 'divider',
                      borderRadius: 1,
                    }}
                  >
                    <Box sx={{ flex: '1 1 8rem', minWidth: 0 }}>
                      <Typography 
                        variant="body2" 
                        color="textSecondary" 
                        sx={{ fontSize: '0.75rem', mb: 0.5 }}
                      >
                        Input #{index + 1}
                      </Typography>
                      <Typography>
                        {input.inputDescription}
                      </Typography>
                    </Box>
                    <Box sx={{ minWidth: 0, maxWidth: '100%' }}>
                      <Typography 
                        variant="body1" 
                        sx={{ 
                          fontWeight: 500,
                          fontFamily: 'monospace',
                          fontSize: '0.875rem',
                          color: 'text.primary'
                        }}
                      >
                        <AmountDisplay description={input.inputDescription}>
                          {input.sourceSatoshis}
                        </AmountDisplay>
                      </Typography>
                    </Box>
                  </Box>
                ))}
              </Box>
            </Paper>
          )}

          {/* Outputs Section */}
          {outputs && outputs.length > 0 && (
            <Paper elevation={0} sx={styles.detailCard}>
              <Box sx={styles.sectionTitle}>
                <CallMadeIcon color="primary" />
                <Typography variant="h6">Outputs</Typography>
                <Typography variant="body2" color="textSecondary">
                  ({outputs.length})
                </Typography>
              </Box>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                {outputs.map((output, index) => (
                  <Box
                    key={index}
                    sx={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 1,
                      overflowWrap: 'anywhere',
                      alignItems: 'center',
                      p: 2,
                      bgcolor: 'background.paper',
                      border: '1px solid',
                      borderColor: 'divider',
                      borderRadius: 1,
                    }}
                  >
                    <Box sx={{ flex: '1 1 8rem', minWidth: 0 }}>
                      <Typography 
                        variant="body2" 
                        color="textSecondary" 
                        sx={{ fontSize: '0.75rem', mb: 0.5 }}
                      >
                        Output #{index + 1}
                      </Typography>
                      <Typography 
                        variant="body2" 
                        sx={{ 
                          wordBreak: 'break-word',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                        }}
                      >
                        {output.outputDescription}
                      </Typography>
                    </Box>
                    <Box sx={{ minWidth: 0, maxWidth: '100%' }}>
                      <Typography 
                        variant="body1" 
                        sx={{ 
                          fontWeight: 500,
                          fontFamily: 'monospace',
                          fontSize: '0.875rem',
                          color: 'text.primary'
                        }}
                      >
                        <AmountDisplay description={output.outputDescription}>
                          {output.satoshis}
                        </AmountDisplay>
                      </Typography>
                    </Box>
                  </Box>
                ))}
              </Box>
            </Paper>
          )}
        </Box>
      </AccordionDetails>
      <Snackbar
        open={Boolean(copyResult)}
        autoHideDuration={copyResult === 'error' ? 6000 : 2000}
        onClose={() => setCopyResult(undefined)}
        anchorOrigin={{
          vertical: 'top',
          horizontal: 'right',
        }}
      >
        <Alert severity={copyResult}>
          {copyResult === 'error' ? 'Select the transaction ID and copy it manually.' : 'Transaction ID copied.'}
        </Alert>
      </Snackbar>
    </Accordion>
  );
};

export default Action;
