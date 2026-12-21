'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { useCreateRenewalCheckout, useVerifyRenewalCheckout } from '../../lib/api/hooks';
import { loadRazorpayScript } from './razorpay';

/** Opens Razorpay Checkout for the next month / year of the plan. */
export function usePayPlan() {
  const create = useCreateRenewalCheckout();
  const verify = useVerifyRenewalCheckout();
  const [paying, setPaying] = useState<'MONTHLY' | 'YEARLY' | null>(null);

  async function pay(plan: 'MONTHLY' | 'YEARLY', onDone?: () => void) {
    setPaying(plan);
    try {
      const res = await create.mutateAsync(plan);
      if (res.mock) {
        setPaying(null);
        toast.error('Online payment is not set up on this server');
        return;
      }
      const ok = await loadRazorpayScript();
      if (!ok) throw new Error('Could not load Razorpay checkout');
      const rzp = new window.Razorpay({
        key: res.razorpay_key_id,
        order_id: res.order_id,
        name: 'PraecisAI',
        description: res.description,
        theme: { color: '#7F5539' },
        handler: (response: any) => {
          verify.mutate(
            {
              order_id: res.order_id,
              payment_id: response.razorpay_payment_id,
              signature: response.razorpay_signature,
            },
            {
              onSuccess: () => {
                setPaying(null);
                toast.success(
                  `Plan paid. Next end date: ${new Date(res.new_end_date).toLocaleDateString('en-IN')}`,
                );
                onDone?.();
              },
              onError: (err: any) => {
                setPaying(null);
                toast.error(`Payment received but not verified yet: ${err.message}. It will show here shortly.`);
              },
            },
          );
        },
        modal: { ondismiss: () => setPaying(null) },
      });
      rzp.on('payment.failed', () => {
        setPaying(null);
        toast.error('Payment failed: nothing was charged. You can try again.');
      });
      rzp.open();
    } catch (err: any) {
      setPaying(null);
      toast.error(err.message);
    }
  }

  return { pay, paying };
}
