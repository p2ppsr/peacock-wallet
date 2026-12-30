import { useEffect, useLayoutEffect, useRef, useState } from 'react'

interface PaymentDetails {
  wallet: object | null
  client: object | null
  sender: string
  recipient: string
  chain: string
  amount: number
  entry?: string
  route: string
  host: string
}

export function samePayment(a: PaymentDetails, b: PaymentDetails): boolean {
  return a.wallet === b.wallet && a.client === b.client && a.sender === b.sender && a.recipient === b.recipient &&
    a.chain === b.chain && a.amount === b.amount && a.entry === b.entry && a.route === b.route && a.host === b.host
}

export function usePaymentReview(details: PaymentDetails, onChange: (message: string) => void) {
  const [review, setReview] = useState<PaymentDetails | null>(null)
  const latest = useRef<PaymentDetails | null>(null)
  const approved = useRef<PaymentDetails | null>(null)
  useLayoutEffect(() => {
    latest.current = details
    return () => { latest.current = null }
  })
  const changed = 'Payment details changed. Review the sending wallet, network and recipient again.'
  useEffect(() => {
    if (review && !samePayment(review, details)) {
      approved.current = null
      setReview(null)
      onChange(changed)
    }
  }, [details, review, onChange])
  const assertReview = (expected: PaymentDetails | null) => {
    if (!expected || approved.current !== expected || !latest.current || !samePayment(expected, latest.current)) throw new Error(changed)
  }
  return {
    confirmOpen: review !== null && samePayment(review, details),
    setConfirmOpen(open: boolean) {
      approved.current = open ? details : null
      setReview(approved.current)
    },
    beginReview() {
      approved.current = details
      setReview(details)
      return () => assertReview(details)
    },
    assertCurrent() {
      assertReview(review)
    }
  }
}
