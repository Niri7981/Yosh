import { z } from 'zod';
import { CrossmintRunTermsSchema } from './crossmint-requests';

export const ProductPurchaseInput = z.object({
  environment: z.literal('staging').optional(), requestId: z.uuid(), provider: z.literal('crossmint'), productUrl: CrossmintRunTermsSchema.shape.productUrl,
  productLabel: z.string().trim().min(1).max(120), quantity: CrossmintRunTermsSchema.shape.quantity,
  fulfillment: z.enum(['digital','physical']), currency: z.literal('USD'), maximumMinor: CrossmintRunTermsSchema.shape.maximumMinor,
}).strict();
export const ProductPurchaseLookup = z.object({ requestId: z.uuid(), includePaymentHistory:z.boolean().optional() }).strict();

export const productPurchaseTools = [
  { name: 'request_product_purchase', path: '/api/agent/product-purchases', schema: ProductPurchaseInput,
    description: 'Prepare a digital guest price check through Yosh. Specify the provider, canonical product URL, exact item name, fulfillment, quantity and all-in USD cap in cents. Reuse the same requestId. May start one owner-enabled quote run, without supplying answers or payment credentials to the merchant. For a free card integration test set environment to staging. The supported digital fixture is April Coloring Page at https://madewithhappy.myshopify.com/products/april-coloring-page (one copy, USD 1).' },
  { name: 'get_product_purchase', path: '/api/agent/product-purchases/status', schema: ProductPurchaseLookup,
    description: 'Read the original product checkout and verified merchant total for this Yosh connection by requestId. Set includePaymentHistory to read the original payment request and matching Yosh submission from provider history. Never starts or pays for a checkout.' },
];

export const productPurchaseErrors = ['AGENT_UNAUTHORIZED','PRODUCT_STAGING_TERMS_MISMATCH','PRODUCT_INPUT_INVALID','PRODUCT_REQUEST_CONFLICT','PRODUCT_REQUEST_NOT_FOUND',
  'PRODUCT_PROVIDER_CONFIG_INVALID','PRODUCT_PROVIDER_BINDING_CHANGED','PRODUCT_CHECKOUT_PAUSED','PRODUCT_STATE_UNAVAILABLE',
  'PRODUCT_CHECKOUT_SHUTTING_DOWN',
  'CROSSMINT_QUOTE_OUTCOME_UNKNOWN','CROSSMINT_QUOTE_OWNER_APPROVAL_REQUIRED','CROSSMINT_QUOTE_MERCHANT_NOT_VERIFIED',
  'CROSSMINT_QUOTE_ALREADY_CLAIMED','CROSSMINT_QUOTE_BINDING_CONFLICT','CROSSMINT_QUOTE_ORIGINAL_MISMATCH',
  'CROSSMINT_READ_UNAVAILABLE','CROSSMINT_READ_DENIED','CROSSMINT_RUN_NOT_FOUND','CROSSMINT_CHECKOUT_INVALID'];
