import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'react-toastify'
import { currentFeeDecision, PermissionFeeCancelled, verifySavedLimit } from '../../permissionFeeConsent'
import { notifyWalletBalanceUpdated } from '../../walletBalanceEvents'
import {
  DialogContent,
  Button,
  Typography,
  Box,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
  Checkbox,
  TextField,
  FormControlLabel
} from '@mui/material'
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline'
import { PermissionDecisionActions, permissionActionGrid, permissionButton } from '../PermissionDecisionActions'
import { permissionActionColors } from '../Theme'
import CustomDialog from '../CustomDialog'
import { WalletContext, WalletContextValue } from '../../WalletContext'
import { UserContext, UserContextValue } from '../../UserContext'
import AppChip from '../AppChip'
import ProtoChip from '../ProtoChip'
import CertificateChip from '../CertificateChip'
import BasketChip from '../BasketChip'
import CounterpartyChip from '../CounterpartyChip'
import { ExchangeRateContext } from '../AmountDisplay/ExchangeRateContextProvider'
import type { GroupedPermissions } from '@bsv/wallet-toolbox-client'
import { permissionFeature } from '../../utils/actionLabelPermission'
import { guardAmountPaste, exactSats, limitText, limitUnit, reviewLimit, type AmountDraft } from '../../utils/walletAmount'

// Local type definitions for group permissions
type ProtocolPermission = {
  protocolID: [number, string]
  counterparty?: string
  description?: string
}

type BasketAccess = {
  basket: string
  description?: string
}

type CertificateAccess = {
  type: string
  fields?: string[]
  verifierPublicKey?: string
  description?: string
}

type SpendingAuthorization = {
  amount: number
  description?: string
}

type GroupRequest = WalletContextValue['groupPermissionRequests'][number]

// A short visit has its own decision. It cannot fall through to the generic
// saved-permissions or spending-limit controls, even after a profile switch.
const FreeVisitDialog = ({ request }: { request: GroupRequest }) => {
  const { managers, activeProfile, network, environment, advanceGroupQueue } = useContext(WalletContext)
  const { groupPermissionModalOpen } = useContext(UserContext)
  const scope = JSON.stringify([network, environment?.chain, activeProfile?.id, activeProfile?.identityKey])
  const [owner] = useState(() => ({ scope, request }))
  const manager = owner.request.permissionsManager
  const changed = owner.scope !== scope || owner.request !== request ||
    !manager || manager !== managers.permissionsManager || !request.allowFreeVisit
  const inProgress = useRef(false)
  const [busy, setBusy] = useState(false)
  const description = useId()

  const todo = request.visitKind === 'todo'
  const socialCert = request.visitKind === 'socialcert'
  const app = todo ? 'ToDo' : socialCert ? 'SocialCert' : 'PaperTrade'
  const decide = async (allow: boolean | 'ask') => {
    if (inProgress.current || (allow && changed)) return
    inProgress.current = true
    setBusy(true)
    try {
      if (allow === 'ask') await manager?.dismissGroupedPermission(owner.request.requestID)
      else if (allow && request.allowFreeVisit) await request.allowFreeVisit()
      else await manager?.denyGroupedPermission(owner.request.requestID)
    } catch {
      toast.error(`This visit ended. Open ${app} again to continue.`)
    } finally {
      advanceGroupQueue(owner.request.requestID)
    }
  }

  return (
    <CustomDialog
      open={groupPermissionModalOpen}
      title={socialCert ? 'Connect to SocialCert?' : `Allow ${app}?`}
      onClose={() => void decide(false)}
      aria-describedby={description}
    >
      <Box id={description} sx={{ pt: 2 }}>
        <Typography component="p" variant="caption" color="text.secondary" sx={{ mb: 1 }}>
          {request.originator}
        </Typography>
        {changed ? (
          <Typography role="alert">Your wallet changed. Open {app} again to check access.</Typography>
        ) : (
          <>
            <Typography sx={{ mb: 0.5, lineHeight: 1.35 }}>{socialCert ? 'Use your wallet identity to verify your email.' : todo ? 'Access is free for 5 minutes.' : 'Profile access ends in 5 minutes. No charge.'}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
              {socialCert ? 'Free for 5 minutes. Saving or paying needs approval.' : todo
                ? 'ToDo can read and save tasks in this profile. You approve each task fee separately.'
                : 'PaperTrade can recognize this profile and check which pages you’ve unlocked. Each payment needs your approval.'}
            </Typography>
          </>
        )}
      </Box>
      <Box aria-busy={busy} sx={{ ...permissionActionColors, ...permissionActionGrid, pt: 2 }}>
        <Button variant="outlined" sx={permissionButton} disabled={busy} onClick={() => void decide(false)}>
          {changed ? 'Close' : 'Don’t allow'}
        </Button>
        {!changed && (
          <Button variant="contained" sx={permissionButton} disabled={busy} onClick={() => void decide(true)}>
            Allow this visit
          </Button>
        )}
        {todo && !changed && (
          <Button variant="text" sx={{ ...permissionButton, gridColumn: '1 / -1' }} disabled={busy} onClick={() => void decide('ask')}>
            Ask each time
          </Button>
        )}
      </Box>
    </CustomDialog>
  )
}

const GroupPermissionHandler = () => {
  const request = useContext(WalletContext).groupPermissionRequests[0]
  return request?.visitKind
    ? <FreeVisitDialog key={request.requestID} request={request} />
    : <StandardGroupPermissionHandler />
}

const StandardGroupPermissionHandler = () => {
  const {
    groupPermissionRequests,
    advanceGroupQueue,
    managers,
    environment,
    settings
  } = useContext<WalletContextValue>(WalletContext)

  const {
    groupPermissionModalOpen
  } = useContext<UserContextValue>(UserContext)

  const rates = useContext(ExchangeRateContext)
  const test = environment?.chain === 'ttn'
  const unit = limitUnit(String(settings?.currency ?? ''), rates, test)
  const [originator, setOriginator] = useState('')
  const [requestID, setRequestID] = useState<string | null>(null)
  const [spendingAuthorization, setSpendingAuthorization] = useState<SpendingAuthorization | undefined>(undefined)
  const [protocolPermissions, setProtocolPermissions] = useState<ProtocolPermission[]>([])
  const [basketAccess, setBasketAccess] = useState<BasketAccess[]>([])
  const [certificateAccess, setCertificateAccess] = useState<CertificateAccess[]>([])
  const [checkedProtocolKeys, setCheckedProtocolKeys] = useState<Set<string>>(new Set())
  const [checkedBasketKeys, setCheckedBasketKeys] = useState<Set<string>>(new Set())
  const [checkedCertificateKeys, setCheckedCertificateKeys] = useState<Set<string>>(new Set())
  const [spendingEnabled, setSpendingEnabled] = useState<boolean>(false)
  const [draft, setDraft] = useState<AmountDraft | null>(null)
  const limit = reviewLimit(draft ?? {
    key: unit.key, text: limitText(spendingAuthorization?.amount, unit, rates)
  }, unit)
  const [isGranting, setIsGranting] = useState(false)
  const decisionInProgress = useRef(false)
  const [showDetails, setShowDetails] = useState(false)

  const isPeerGroupedRequest = useMemo(() => {
    if (!protocolPermissions.length) return false
    if (basketAccess.length || certificateAccess.length || spendingAuthorization) return false
    const allLevel2 = protocolPermissions.every(p => (p.protocolID?.[0] ?? 0) === 2)
    if (protocolPermissions.some(p => permissionFeature(p.protocolID[0], p.protocolID[1])?.kind === 'ecpm' && (!p.counterparty || p.counterparty === 'self'))) return false
    if (!allLevel2) return false
    const cps = new Set(protocolPermissions.map(p => p.counterparty ?? 'self'))
    return cps.size === 1
  }, [protocolPermissions, basketAccess, certificateAccess, spendingAuthorization])

  const peerCounterparty = useMemo(() => {
    if (!isPeerGroupedRequest) return null
    return protocolPermissions[0]?.counterparty ?? 'self'
  }, [isPeerGroupedRequest, protocolPermissions])

  const protocolKey = (p: ProtocolPermission) => {
    const sec = p.protocolID?.[0] ?? 0
    const name = p.protocolID?.[1] ?? ''
    const cp = p.counterparty ?? 'self'
    return sec === 2 ? `${name}|${cp}` : `${name}`
  }

  const basketKey = (b: BasketAccess) => b.basket

  const certificateKey = (c: CertificateAccess) => {
    const type = c.type ?? ''
    const verifier = c.verifierPublicKey ?? ''
    const fields = (c.fields ?? []).slice().sort().join('|')
    return `${type}|${verifier}|${fields}`
  }

  const hasAccess = checkedProtocolKeys.size + checkedBasketKeys.size + checkedCertificateKeys.size > 0
  const invalidLimit = spendingEnabled && !limit.sats
  const saveUnavailable = invalidLimit
    ? 'Check the limit or turn off automatic payments.'
    : !hasAccess && !spendingEnabled ? 'No permissions to save.' : undefined

  // Once a user edits a limit, never reinterpret that text under another quote.
  const activeRequest = groupPermissionRequests[0]?.requestID
  useLayoutEffect(() => {
    const changed = !!draft && draft.key !== unit.key
    if (!changed && requestID === activeRequest) return
    const pending = currentFeeDecision()
    if (pending && pending.requestID === requestID && pending.manager === managers.permissionsManager &&
      (requestID !== activeRequest || pending.amount !== undefined)) {
      pending.decide(false)
    }
    if (changed && draft.text) setDraft({ key: '', text: '' })
  }, [unit.key, draft, requestID, activeRequest, managers.permissionsManager])

  const finishWithoutSaving = async (deny: boolean) => {
    if (!requestID || decisionInProgress.current) return
    const pm = managers.permissionsManager
    if (!pm) return
    decisionInProgress.current = true
    setIsGranting(true)
    try {
      if (deny) await pm.denyGroupedPermission(requestID)
      else await pm.dismissGroupedPermission(requestID)
      advanceGroupQueue(requestID)
    } catch {
      toast.error('Couldn’t confirm the request. Check its status in the app.')
    } finally { decisionInProgress.current = false; setIsGranting(false) }
  }
  const askEachTime = () => finishWithoutSaving(false)

  const handleGrant = async (button: HTMLButtonElement) => {
    if (decisionInProgress.current || saveUnavailable || !requestID || activeRequest !== requestID) return
    decisionInProgress.current = true
    setIsGranting(true)
    try {
      // Grant only checked scopes. Other requests keep the existing individual-prompt path.
      const granted: Partial<GroupedPermissions> = {
        protocolPermissions: protocolPermissions.filter(p => checkedProtocolKeys.has(protocolKey(p))) as any,
        basketAccess: basketAccess.filter(b => checkedBasketKeys.has(basketKey(b))) as any,
        certificateAccess: certificateAccess.filter(c => checkedCertificateKeys.has(certificateKey(c))) as any
      }

      if (spendingAuthorization && spendingEnabled) {
        if (!limit.sats) return
        granted.spendingAuthorization = {
          amount: limit.sats,
          description: spendingAuthorization.description
        } as any
      }

      let grantedSuccessfully = false
      if (requestID) {
        try {
          const pm = managers.permissionsManager
          if (!pm) throw new Error('Wallet unavailable')
          await pm.grantGroupedPermission({
            requestID,
            granted: granted as GroupedPermissions,
            expiry: 0 // Never expires
          })
          if (granted.spendingAuthorization && !await verifySavedLimit(pm, originator, granted.spendingAuthorization.amount)) {
            toast.warning('The monthly limit could not be confirmed. Check Manage App before trying again.')
          }
          grantedSuccessfully = true
        } catch (error) {
          if (error instanceof PermissionFeeCancelled) {
            // Restore keyboard focus after the disabled button becomes available again.
            requestAnimationFrame(() => button.focus())
            return
          }
          toast.error('Couldn’t confirm the saved choices. Check Manage App before trying again.')
          advanceGroupQueue(requestID)
        }
      }

      if (grantedSuccessfully) {
        try {
          const normOriginator = originator ? originator.replace(/^https?:\/\//, '') : originator
          if ((granted as any)?.protocolPermissions?.length) {
            window.dispatchEvent(new CustomEvent('protocol-permissions-changed', { detail: { op: 'grant-group', originator: normOriginator } }))
          }
          if ((granted as any)?.basketAccess?.length) {
            window.dispatchEvent(new CustomEvent('basket-access-changed', { detail: { op: 'grant-group', originator: normOriginator } }))
          }
          if ((granted as any)?.certificateAccess?.length) {
            window.dispatchEvent(new CustomEvent('cert-access-changed', { detail: { op: 'grant-group', originator: normOriginator } }))
          }
          if ((granted as any)?.spendingAuthorization) {
            window.dispatchEvent(new CustomEvent('spending-authorization-changed', { detail: { op: 'grant-group', originator: normOriginator } }))
          }
        } catch {
          // ignore
        }
        advanceGroupQueue(requestID ?? undefined)
      }
    } finally {
      notifyWalletBalanceUpdated()
      decisionInProgress.current = false
      setIsGranting(false)
    }
  }

  useEffect(() => {
    // Monitor the group permission requests from the wallet context
    if (groupPermissionRequests && groupPermissionRequests.length > 0) {
      // Get the first group permission request
      const currentRequest = groupPermissionRequests[0] as any

      if ((currentRequest as any)?.requestID && (currentRequest as any).requestID === requestID) {
        return
      }

      // Process the current request
      const processRequest = async () => {
        try {
          const { requestID, originator, permissions } = currentRequest
          const groupPermissions = permissions || {
            protocolPermissions: [],
            basketAccess: [],
            certificateAccess: []
          }

          setRequestID(requestID)
          setOriginator(originator || '')
          setShowDetails(false)

          const newProtocolPermissions = (groupPermissions?.protocolPermissions) || []
          setProtocolPermissions(newProtocolPermissions)
          setCheckedProtocolKeys(new Set(newProtocolPermissions.map(protocolKey)))

          const newBasketAccess = (groupPermissions?.basketAccess) || []
          setBasketAccess(newBasketAccess)
          setCheckedBasketKeys(new Set(newBasketAccess.map(basketKey)))

          const newCertificateAccess = (groupPermissions?.certificateAccess)
            ? groupPermissions.certificateAccess.map((x: CertificateAccess) => ({
              ...x,
              fields: Array.isArray(x.fields)
                ? x.fields
                : x.fields
                  ? Object.keys(x.fields)
                  : []
            }))
            : []
          setCertificateAccess(newCertificateAccess)
          setCheckedCertificateKeys(new Set(newCertificateAccess.map(certificateKey)))

          setSpendingAuthorization(groupPermissions?.spendingAuthorization)
          setSpendingEnabled(!!groupPermissions?.spendingAuthorization)
          setDraft(null)
        } catch (e) {
          console.error('Error processing group permission request:', e)
        }
      }

      processRequest()
    } else {
      // Reset the dialog when there are no requests
      setOriginator('')
      setRequestID(null)
      setSpendingAuthorization(undefined)
      setProtocolPermissions([])
      setBasketAccess([])
      setCertificateAccess([])
      setCheckedProtocolKeys(new Set())
      setCheckedBasketKeys(new Set())
      setCheckedCertificateKeys(new Set())
      setSpendingEnabled(false)
      setDraft(null)
      setShowDetails(false)
    }
  }, [groupPermissionRequests, advanceGroupQueue, requestID])

  const handleDialogClose = (_event: any, reason?: string) => {
    // Close and Escape decline this request, as on mobile. Only an explicit
    // "Ask each time" should continue to individual prompts.
    if (reason !== 'backdropClick') void finishWithoutSaving(true)
  }

  // Show only the access that would be saved, including after customization.
  const selectedProtocols = protocolPermissions.filter(permission => checkedProtocolKeys.has(protocolKey(permission)))
  const summary = [
    ...new Set(selectedProtocols.map(permission => {
      const feature = permissionFeature(permission.protocolID[0], permission.protocolID[1])
      return feature ? `${feature.title}: ${feature.feature}` : 'Use your wallet identity to sign and encrypt data'
    })),
    checkedBasketKeys.size > 0 && 'Store and access data in your wallet',
    checkedCertificateKeys.size > 0 && 'View your identity credentials'
  ].filter((item): item is string => typeof item === 'string')
  const hasEcpm = selectedProtocols.some(permission => permissionFeature(permission.protocolID[0], permission.protocolID[1])?.kind === 'ecpm')

  // Generate app-specific context message
  const getContextMessage = () => {
    const appName = originator || 'This app'
    if (isPeerGroupedRequest && peerCounterparty) {
      return `How should ${appName} request access for this person or service?`
    }
    return `How should ${appName} ask for access?`
  }

  return (
    <CustomDialog
      open={groupPermissionModalOpen && groupPermissionRequests.length > 0}
      onClose={handleDialogClose}
      maxWidth='md'
      fullWidth
      title={isPeerGroupedRequest ? 'Trust This Peer?' : 'App Permissions Request'}
    >
      <DialogContent sx={{ flex: 'none', overflow: 'visible', px: { xs: 0, sm: 2 } }}>
        <Box sx={{ textAlign: 'center', mb: 3 }}>
          {originator && (
            <AppChip
              stacked
              showDomain
              label={originator}
              clickable={false}
            />
          )}
          {isPeerGroupedRequest && peerCounterparty && (
            <Box sx={{ mt: 1 }}>
              <Typography variant='caption' color='text.secondary'>
                Counterparty
              </Typography>
              {peerCounterparty && (
                <Box sx={{ mt: 0.25, display: 'flex', justifyContent: 'center' }}>
                  <CounterpartyChip
                    counterparty={peerCounterparty}
                    clickable={false}
                    layout="compact"
                  />
                </Box>
              )}
            </Box>
          )}
        </Box>

        <Typography variant='body1' sx={{ mb: 3, color: 'text.primary', lineHeight: 1.6 }}>
          {getContextMessage()}
        </Typography>

        {summary.length > 0 && (
          <List sx={{ mb: 2 }}>
            {summary.map(item => (
              <ListItem key={item} sx={{ py: 1 }}>
                <ListItemIcon>
                  <CheckCircleOutlineIcon color='primary' />
                </ListItemIcon>
                <ListItemText primary={item} />
              </ListItem>
            ))}
          </List>
        )}

        {hasEcpm && <Typography variant="body2" sx={{ mb: 2 }}>Data masking grants no payment permission. Payments require a separate approval or a separately approved spending limit.</Typography>}

        {spendingAuthorization && (
          <Box sx={{ mt: 3, p: 2, bgcolor: 'action.hover', borderRadius: 1 }}>
            <Typography variant='subtitle2' sx={{ mb: 0.5 }}>
              Monthly spending limit
            </Typography>
            <FormControlLabel
              control={
                <Checkbox
                  checked={spendingEnabled}
                  disabled={isGranting}
                  onChange={(e) => setSpendingEnabled(e.target.checked)}
                  inputProps={{
                    'aria-label': 'Enable automatic payments'
                  }}
                  data-testid="group-permission-spending-enabled"
                  data-proofrun="group-permission-spending-enabled"
                />
              }
              label='Enable automatic payments'
            />
            {spendingEnabled && (
              <Box sx={{ mt: 1 }}>
                <TextField
                  label={`Max ${unit.label}`}
                  type="text"
                  value={limit.text}
                  disabled={isGranting}
                  onPaste={guardAmountPaste(unit.key, setDraft)}
                  onChange={event => setDraft({ key: unit.key, text: event.target.value })}
                  fullWidth
                  inputProps={{
                    inputMode: unit.numeric ? 'numeric' : 'decimal',
                    'aria-label': 'Grouped spending maximum'
                  }}
                  data-testid="group-permission-spending-amount"
                  data-proofrun="group-permission-spending-amount"
                  helperText={limit.error || `Up to ${exactSats(limit.sats, test)} each month without asking again.`}
                  error={invalidLimit}
                />
              </Box>
            )}
          </Box>
        )}

        {(protocolPermissions.length > 0 || basketAccess.length > 0 || certificateAccess.length > 0) && (
          <Button
            onClick={() => setShowDetails(s => !s)}
            variant="text"
            sx={{ mt: 1, minHeight: 44, px: 1, overflowWrap: 'normal' }}
            size="small"
            aria-expanded={showDetails}
            data-testid="group-permission-toggle-details"
            data-proofrun="group-permission-toggle-details"
          >
            {showDetails ? 'Hide options' : 'Customize access'}
          </Button>
        )}
        {showDetails && (
          <Box sx={{ mt: 1 }}>
            {protocolPermissions.length > 0 && (
              <Box sx={{ mb: 2 }}>
                <Typography variant='subtitle2' gutterBottom>
                  App features ({protocolPermissions.length})
                </Typography>
                {protocolPermissions.map((x, i) => (
                  <Box key={i} sx={{ ml: 2, mb: 1 }}>
                    <FormControlLabel
                      control={
                        <Checkbox
                          checked={checkedProtocolKeys.has(protocolKey(x))}
                          inputProps={{
                            'aria-label': `Include protocol permission ${x.protocolID?.[1] ?? i + 1}`
                          }}
                          data-testid={`group-permission-protocol-${i}`}
                          data-proofrun={`group-permission-protocol-${i}`}
                          onChange={(e) => {
                            const key = protocolKey(x)
                            setCheckedProtocolKeys(prev => {
                              const next = new Set(prev)
                              if (e.target.checked) next.add(key)
                              else next.delete(key)
                              return next
                            })
                          }}
                        />
                      }
                      label={
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <ProtoChip
                            protocolID={x.protocolID[1]}
                            securityLevel={x.protocolID[0]}
                            counterparty={x.counterparty}
                            clickable={false}
                            canRevoke={false}
                            layout="compact"
                          />
                          {x.protocolID?.[0] === 2 && x.counterparty && (
                            <CounterpartyChip counterparty={x.counterparty} clickable={false} size={1.0} layout="compact" />
                          )}
                          {(permissionFeature(x.protocolID[0], x.protocolID[1])?.description || x.description) && (
                            <Typography variant='caption' color='text.secondary'>
                              {permissionFeature(x.protocolID[0], x.protocolID[1])?.description || x.description}
                            </Typography>
                          )}
                        </Box>
                      }
                    />
                  </Box>
                ))}
              </Box>
            )}

            {certificateAccess.length > 0 && (
              <Box sx={{ mb: 2 }}>
                <Typography variant='subtitle2' gutterBottom>
                  Verified details ({certificateAccess.length})
                </Typography>
                {certificateAccess.map((x, i) => (
                  <Box key={i} sx={{ ml: 2, mb: 1 }}>
                    <FormControlLabel
                      control={
                        <Checkbox
                          checked={checkedCertificateKeys.has(certificateKey(x))}
                          inputProps={{
                            'aria-label': `Include certificate access ${x.type ?? i + 1}`
                          }}
                          data-testid={`group-permission-certificate-${i}`}
                          data-proofrun={`group-permission-certificate-${i}`}
                          onChange={(e) => {
                            const key = certificateKey(x)
                            setCheckedCertificateKeys(prev => {
                              const next = new Set(prev)
                              if (e.target.checked) next.add(key)
                              else next.delete(key)
                              return next
                            })
                          }}
                        />
                      }
                      label={
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <CertificateChip
                            certType={x.type}
                            certVerifier={x.verifierPublicKey}
                            clickable={false}
                            canRevoke={false}
                          />
                          {x.verifierPublicKey && (
                            <CounterpartyChip counterparty={x.verifierPublicKey} clickable={false} size={1.0} layout="compact" />
                          )}
                          {x.description && (
                            <Typography variant='caption' color='text.secondary'>
                              — {x.description}
                            </Typography>
                          )}
                        </Box>
                      }
                    />
                  </Box>
                ))}
              </Box>
            )}

            {basketAccess.length > 0 && (
              <Box sx={{ mb: 2 }}>
                <Typography variant='subtitle2' gutterBottom>
                  Saved app data ({basketAccess.length})
                </Typography>
                {basketAccess.map((x, i) => (
                  <Box key={i} sx={{ ml: 2, mb: 1 }}>
                    <FormControlLabel
                      control={
                        <Checkbox
                          checked={checkedBasketKeys.has(basketKey(x))}
                          inputProps={{
                            'aria-label': `Include basket access ${x.basket ?? i + 1}`
                          }}
                          data-testid={`group-permission-basket-${i}`}
                          data-proofrun={`group-permission-basket-${i}`}
                          onChange={(e) => {
                            const key = basketKey(x)
                            setCheckedBasketKeys(prev => {
                              const next = new Set(prev)
                              if (e.target.checked) next.add(key)
                              else next.delete(key)
                              return next
                            })
                          }}
                        />
                      }
                      label={
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <BasketChip basketId={x.basket} clickable={false} canRevoke={false} layout="compact" />
                          {x.description && (
                            <Typography variant='caption' color='text.secondary'>
                              — {x.description}
                            </Typography>
                          )}
                        </Box>
                      }
                    />
                  </Box>
                ))}
              </Box>
            )}
          </Box>
        )}
      </DialogContent>
      <PermissionDecisionActions
        id="group-permission"
        denyLabel={isPeerGroupedRequest ? 'Don’t trust' : 'Don’t allow'}
        allowLabel="Ask each time"
        allowId="group-permission-ask"
        saveUnavailable={saveUnavailable}
        saveId="group-permission-allow"
        busy={isGranting}
        onDeny={() => void finishWithoutSaving(true)}
        onAllow={askEachTime}
        onSave={handleGrant}
      />
    </CustomDialog>
  )
}

export default GroupPermissionHandler
