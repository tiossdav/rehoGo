export type SendSms = (phone: string, message: string) => Promise<void>;

/** Development only: prints the message in the server terminal. No real SMS provider is chosen yet. */
export const consoleSms: SendSms = async (phone, message) => {
  console.log(`[dev SMS to ${phone}] ${message}`);
};
