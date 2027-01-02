import { isPaperTradeOrigin } from '../../paperTradeOrigin'
import { spendingLimitAction } from '../../spendingLimitRequest'
import { toast } from 'react-toastify'
import { currentFeeDecision, PermissionFeeCancelled, verifySavedLimit } from '../../permissionFeeConsent'
import { notifyWalletBalanceUpdated } from '../../walletBalanceEvents'
import { useContext, useRef, useState, useLayoutEffect } from 'react'
import {
  DialogContent,
  Button,
  Box,
  Stack,
  Typography,
  Tooltip
} from '@mui/material'
import InfoOutlined from '@mui/icons-material/InfoOutlined'
import { ExchangeRateContext } from '../AmountDisplay/ExchangeRateContextProvider'
import { exactSats, limitUnit, validSats, walletUnit } from '../../utils/walletAmount'
import { permissionActionGrid, permissionButton } from '../PermissionDecisionActions'
import { permissionActionColors } from '../Theme'
import CustomDialog from '../CustomDialog'
import { WalletContext } from '../../WalletContext'
import { UserContext } from '../../UserContext'
import { PermissionHeader, RequestCard, Surface } from '../permissions/PermissionScaffold'


const SpendingAuthorizationHandler: React.FC = () => {
  const {
    managers, spendingRequests, advanceSpendingQueue, environment, settings
  } = useContext(WalletContext)

  const { spendingAuthorizationModalOpen } = useContext(UserContext)

  const rates = useContext(ExchangeRateContext)
  const test = environment?.chain === 'ttn'
  const [showLineItems, setShowLineItems] = useState(false)
  const currentPerm = spendingRequests[0]
  const paperTrade = isPaperTradeOrigin(currentPerm?.originator)
  const owner = currentPerm?.permissionsManager ?? managers.permissionsManager
  const changed = owner !== managers.permissionsManager
  const edit = paperTrade ? undefined : spendingLimitAction(managers.permissionsManager, currentPerm)
  const isSpendingLimitIncrease = edit === 'increase'
  const isCreateSpendingLimit = edit === 'create'
  const fromEditor = isSpendingLimitIncrease || isCreateSpendingLimit
  const unit = limitUnit(String(settings?.currency ?? ''), rates, test)
  const [entry, setEntry] = useState<{ id: string; key: string }>()
  const id = currentPerm?.requestID
  const expired = fromEditor && (entry?.id !== id || entry.key !== unit.key)
  useLayoutEffect(() => {
    setShowLineItems(false)
    setEntry(id ? { id, key: unit.key } : undefined)
  }, [id])
  useLayoutEffect(() => {
    const pending = currentFeeDecision()
    if (expired && pending && pending.requestID === id && pending.manager === managers.permissionsManager) {
      pending.decide(false)
    }
  }, [expired, id, managers.permissionsManager])

  const handleCancel = async () => {
    if (decisionInProgress.current || !currentPerm) return
    decisionInProgress.current = true
    try {
      await owner?.denyPermission(currentPerm.requestID)
    } catch {
      if (!changed) toast.error('This payment request has ended. Check Activity before trying again.')
    } finally {
      decisionInProgress.current = false
      advanceSpendingQueue(currentPerm.requestID)
    }
  }

  const decisionInProgress = useRef(false)
  const handleGrant = async ({ singular = true, amount }: { singular?: boolean, amount?: number }) => {
    const request = spendingRequests[0]
    const pm = managers.permissionsManager
    if (changed || expired || !request || !pm || decisionInProgress.current || !validSats(request.authorizationAmount)) return
    if (!singular && (paperTrade || !validSats(amount))) return
    decisionInProgress.current = true
    try {
      await pm.grantPermission({ requestID: request.requestID, ephemeral: singular, amount })
      if (!singular && amount !== undefined) {
        if (!await verifySavedLimit(pm, request.originator, amount)) {
          toast.warning('The monthly limit could not be confirmed. Check Manage App before trying again.')
        } else {
          window.dispatchEvent(new CustomEvent('spending-authorization-changed', { detail: { op: 'grant', originator: request.originator } }))
        }
      }
      advanceSpendingQueue(request.requestID)
    } catch (error) {
      if (error instanceof PermissionFeeCancelled) return
      toast.error(paperTrade ? 'Check Activity before trying again. This payment could not be confirmed.' : 'Couldn’t confirm the outcome. Check Activity and the app’s saved limit before trying again.')
      advanceSpendingQueue(request.requestID)
    } finally {
      decisionInProgress.current = false
      notifyWalletBalanceUpdated()
    }
  }

  if (spendingRequests.length === 0) {
    return null
  }

  if (changed) {
    return (
      <CustomDialog open={spendingAuthorizationModalOpen} title="Your wallet changed" onClose={handleCancel}>
        <Typography role="alert">Return to the app to review the request again.</Typography>
        <Button variant="outlined" sx={permissionButton} onClick={handleCancel}>Close</Button>
      </CustomDialog>
    )
  }

  const requested = currentPerm.authorizationAmount
  const valid = validSats(requested) && !expired
  const display = expired ? 'The rate or currency changed. Decline and enter the limit again.' :
    valid ? exactSats(requested, test) : 'Amount unavailable'
  const usd = walletUnit('USD', rates, false)
  const suggested = !paperTrade && !test && valid && usd.available
    ? ['5', '10', '20', '50'].map(text => usd.parse(text).satoshis)
      .find(amount => validSats(amount) && amount >= requested && amount > currentPerm.amountPreviouslyAuthorized)
    : undefined

  return (
    <CustomDialog
      open={spendingAuthorizationModalOpen}
      title={paperTrade ? 'Approve this PaperTrade payment?' : 'Permission needed'}
      onClose={paperTrade ? handleCancel : undefined}
    >
      <DialogContent sx={{ pt: paperTrade ? 1 : 0, px: 0, flex: 'none', overflow: 'visible' }}>
        <Stack spacing={2}>
          {paperTrade ? (
            <Box sx={{ overflowWrap: 'anywhere' }}>
              <Typography component="p" variant="caption" color="text.secondary">{currentPerm.originator}</Typography>
              {currentPerm.description && <Typography sx={{ mt: 1, textWrap: 'pretty' }}>{currentPerm.description}</Typography>}
            </Box>
          ) : <PermissionHeader
            appDomain={currentPerm.originator}
            contextLine={fromEditor ? 'Monthly spending permission' : 'wants to spend from your wallet'}
          />}

          {!fromEditor && !paperTrade && <RequestCard
            title={currentPerm.renewal ? 'Spending check-in' : 'Spending request'}
            body={currentPerm.description || 'The app is asking to spend your funds. Decide if that is expected.'}
          />}

          {fromEditor ? (
            <Surface>
              <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 700 }}>
                {isSpendingLimitIncrease ? 'New monthly limit' : 'Set a spending limit'}
              </Typography>
              <Typography variant="h5" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
                {display}
              </Typography>
              {valid && <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                {isSpendingLimitIncrease ? 'This replaces the previous limit. ' : ''}
                The app can spend up to this amount each month without asking again.
              </Typography>}
            </Surface>
          ) : (
            <Surface>
              <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 700 }}>
                {paperTrade ? 'You pay' : 'Requested this time'}
              </Typography>
              <Typography variant="h5" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
                {display}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                {valid ? paperTrade ? 'One payment only.' : 'Allow once covers only this payment.' : 'Decline this request and check the amount with the app.'}
              </Typography>
              {currentPerm.lineItems.length > 0 && (
                <>
                  <Button
                    size="small"
                    onClick={() => setShowLineItems(!showLineItems)}
                    aria-expanded={showLineItems}
                    aria-label={showLineItems ? 'Hide spending details' : 'Show spending details'}
                    data-testid="spending-prompt-toggle-details"
                    data-proofrun="spending-prompt-toggle-details"
                    sx={{
                      minHeight: paperTrade ? 44 : undefined,
                      fontSize: '0.75rem',
                      textTransform: 'none',
                      color: 'text.secondary',
                      mt: 1
                    }}
                  >
                    {showLineItems ? 'Hide details' : paperTrade ? 'Show details' : 'See itemized spend'}
                  </Button>

                  {showLineItems && (
                    <Stack component="ul" spacing={1.5} sx={{ pl: 0, listStyle: 'none', overflowWrap: 'anywhere' }}>
                      {currentPerm.lineItems.map((item, idx) => (
                        <Box component="li" key={idx}>
                          <Typography variant="body2" color="text.secondary">
                            {item.description || 'Payment detail'}
                          </Typography>
                          <Typography fontWeight={600}>
                            {item.type === 'input' ? 'Applied credit −' : ''}
                            {exactSats(item.satoshis, test)}
                          </Typography>
                        </Box>
                      ))}
                    </Stack>
                  )}
                </>
              )}
            </Surface>
          )}
        </Stack>

      </DialogContent>
      <Box sx={{ ...permissionActionColors, flexShrink: 0, pt: 2, pb: 1 }}>
        <Box sx={permissionActionGrid}>
          <Button
            sx={permissionButton}
            variant="outlined"
            color="inherit"
            onClick={handleCancel}
            data-testid="spending-prompt-deny"
            data-proofrun="spending-prompt-deny"
          >
            Don’t allow
          </Button>
          {isSpendingLimitIncrease ? (
            <Button
              sx={permissionButton}
              variant="contained"
              color="primary"
              disabled={!valid}
              onClick={() => handleGrant({ singular: false, amount: currentPerm.authorizationAmount })}
              data-testid="spending-prompt-approve-increase"
              data-proofrun="spending-prompt-approve-increase"
            >
              Raise limit
            </Button>
          ) : isCreateSpendingLimit ? (
            <Button
              sx={permissionButton}
              variant="contained"
              color="primary"
              disabled={!valid}
              onClick={() => handleGrant({ singular: false, amount: currentPerm.authorizationAmount })}
              data-testid="spending-prompt-set-limit"
              data-proofrun="spending-prompt-set-limit"
            >
              Set limit
            </Button>
          ) : (
            <Button
              sx={permissionButton}
              variant="contained"
              color="primary"
              disabled={!valid}
              onClick={() => handleGrant({ singular: true })}
              data-testid="spending-prompt-spend"
              data-proofrun="spending-prompt-spend"
            >
              {paperTrade ? 'Approve payment' : 'Allow once'}
            </Button>
          )}
        </Box>
        {!isSpendingLimitIncrease && !isCreateSpendingLimit && suggested !== undefined && (
          <Tooltip
            describeChild
            title="Auto-approve future payments in this app up to this limit. You can revoke anytime."
            arrow
            placement="top"
          >
            <Button
              variant="text"
              fullWidth
              sx={{ ...permissionButton, mt: 0.5, textDecoration: 'underline' }}
              onClick={() => handleGrant({ singular: false, amount: suggested })}
              data-testid="spending-prompt-allow-up-to"
              data-proofrun="spending-prompt-allow-up-to"
              endIcon={<InfoOutlined sx={{ fontSize: '16px !important' }} />}
            >
              <span>
                Allow up to {exactSats(suggested, test)} per month
              </span>
            </Button>
          </Tooltip>
        )}
      </Box>
    </CustomDialog>
  )
}

export default SpendingAuthorizationHandler
