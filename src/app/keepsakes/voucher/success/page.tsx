import { Navigation } from '@/components/sections/Navigation';
import { Footer } from '@/components/sections/Footer';
export const metadata = { title: 'Keepsake voucher | StreamTODAY Studios', robots: { index: false, follow: false } };
export default function VoucherSuccessPage() {
  // A browser redirect is NOT evidence of payment or email delivery. No buyer information or code is revealed.
  return <main className="min-h-screen"><Navigation/><section className="pt-32 pb-20 bg-black text-white"><div className="max-w-2xl mx-auto px-6 text-center"><h1 className="text-4xl font-bold mb-6">Thank you for choosing a Keepsake voucher.</h1><p className="text-lg text-gray-300 mb-6">If your payment has completed, your printable voucher will be sent to the email address used at checkout. Please check your inbox and junk folder.</p><p>If you have a payment receipt but have not received the voucher, contact <a className="underline" href="mailto:hello@streamtoday.co.uk">hello@streamtoday.co.uk</a>. Please do not purchase again.</p></div></section><Footer/></main>;
}
