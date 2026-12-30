import { ReactNode } from 'react'
import { Box, Stack, Typography } from '@mui/material'
import { SxProps, Theme } from '@mui/material/styles'
import deterministicColor from '../../utils/deterministicColor'

type InfoRowProps = {
  label: string
  value: ReactNode
  muted?: boolean
}

type PermissionHeaderProps = {
  appDomain?: string
  contextLine?: string
  gradient?: string
}

type RequestCardProps = {
  title: string
  body: ReactNode
}

type SurfaceProps = {
  children: ReactNode
  sx?: SxProps<Theme>
}

const surfaceBase: SxProps<Theme> = {
  p: 2,
  borderRadius: 2,
  border: '1px solid',
  borderColor: 'divider',
  bgcolor: 'background.paper',
  boxShadow: 'none'
}

/** Shared surface styling for dark, elevated panels */
export const Surface = ({ children, sx }: SurfaceProps) => (
  <Box sx={{ ...surfaceBase, ...sx }}>
    {children}
  </Box>
)

/** Simple row for label/value pairs */
export const InfoRow = ({ label, value, muted }: InfoRowProps) => (
  <Stack
    direction="row"
    justifyContent="space-between"
    alignItems="flex-start"
    spacing={2}
    sx={{
      py: 1.25,
      px: 1,
      borderRadius: 1.5,
      backgroundColor: 'action.hover',
      border: '1px solid',
      borderColor: 'divider'
    }}
  >
    <Typography variant="caption" sx={{ textTransform: 'uppercase', letterSpacing: 0.8, color: 'text.secondary' }}>
      {label}
    </Typography>
    <Typography
      variant="body1"
      sx={{
        fontWeight: 700,
        color: muted ? 'text.secondary' : 'text.primary',
        textAlign: 'right',
        wordBreak: 'break-word',
        maxWidth: '65%'
      }}
    >
      {value}
    </Typography>
  </Stack>
)

/** Prominent header that centers the requesting app */
export const PermissionHeader = ({ appDomain, contextLine, gradient }: PermissionHeaderProps) => {
  const accent = gradient || deterministicColor(appDomain || 'app')

  return (
    <Stack spacing={0.5} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Box aria-hidden sx={{ height: 4, backgroundImage: accent, borderRadius: 2 }} />
      <Typography variant="subtitle1" sx={{ fontWeight: 700, lineHeight: 1.35, color: 'text.primary' }}>
        {appDomain || 'Unknown app'}
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {contextLine || 'is asking for permission'}
      </Typography>
    </Stack>
  )
}

/** Compact card used to explain what the app wants */
export const RequestCard = ({ title, body }: RequestCardProps) => (
  <Surface sx={{ mt: 1 }}>
    <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 700 }}>
      {title}
    </Typography>
    <Typography variant="body1" color="text.secondary" sx={{ lineHeight: 1.6 }}>
      {body}
    </Typography>
  </Surface>
)

export default {
  InfoRow,
  PermissionHeader,
  RequestCard
}
