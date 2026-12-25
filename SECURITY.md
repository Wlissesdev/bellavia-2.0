# Security notes — BELLAVIA

## Security baseline

This application handles customer contact/address data, checkout details, administrator accounts, payment-provider identifiers, and user-uploaded images. Treat it as a commerce system with personal data.

The security baseline is mapped to:
- OWASP ASVS 5.0.0 (verification requirements)
- OWASP Top 10 2025 (risk awareness)
- NIST SP 800-218 SSDF (secure development lifecycle)

## Controls in the repository

- Supabase RLS is enabled for the main application tables.
- Product writes are restricted to authenticated administrators through `user_roles`.
- Order reads are restricted to administrators; anonymous order listing is not permitted.
- Payment-provider credentials and Supabase service-role credentials must remain in Edge Function secrets only.
- The browser must never log or persist full payment-card data.
- Payment webhooks must be authenticated and verified against the payment provider before an order is marked paid.

## Required deployment configuration

Set these values in Supabase Edge Function secrets, not in Vite variables or committed files:

- `IRONPAY_API_TOKEN`
- `IRONPAY_WEBHOOK_SECRET` (required; rotate it if it has ever been exposed)
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_ANON_KEY`
- `STORE_BASE_URL`
- `ALLOWED_ORIGINS` (comma-separated exact HTTPS origins)

The service-role key must never use a `VITE_` prefix.

## Operational checks still required

- Apply the SQL migration in a staging Supabase project first, then production.
- Verify order list access with an anonymous key (must be denied) and with an admin session (must work).
- Verify webhook invalid-secret, unknown-transaction, unpaid-transaction and confirmed-paid paths.
- Configure provider-supported card tokenization before enabling credit-card checkout. Do not accept or log raw card numbers/CVV in application code.
- Review Supabase Storage upload policies and confirm non-admin upload attempts are denied.
- Run dependency audit, lint, typecheck and production build before release.

This file is a control checklist, not a certification or a claim that the application is vulnerability-free.
