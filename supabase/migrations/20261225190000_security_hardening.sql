-- Security hardening: customer order data and administrative storage
-- Orders contain customer names, email addresses, phone numbers and delivery addresses.
-- Never expose these records through anonymous PostgREST access.

DROP POLICY IF EXISTS "Orders viewable by customer email" ON public.orders;
DROP POLICY IF EXISTS "Anyone can create orders" ON public.orders;
DROP POLICY IF EXISTS "Admins can view orders" ON public.orders;

CREATE POLICY "Admins can view orders"
ON public.orders
FOR SELECT
TO authenticated
USING (public.has_role(auth.uid(), 'admin'));

-- Checkout is performed by the trusted Edge Function with service_role.
-- Do not allow anonymous or ordinary authenticated clients to invoke this
-- legacy SECURITY DEFINER helper directly.
REVOKE EXECUTE ON FUNCTION public.create_validated_order(
  TEXT, TEXT, TEXT, TEXT, JSONB, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_validated_order(
  TEXT, TEXT, TEXT, TEXT, JSONB, TEXT
) TO service_role;

-- Administrators need to see inactive catalogue items in the admin dashboard.
DROP POLICY IF EXISTS "Admins can view all products" ON public.products;
CREATE POLICY "Admins can view all products"
ON public.products
FOR SELECT
TO authenticated
USING (public.has_role(auth.uid(), 'admin'));

-- Public read access to product images remains; uploads and mutations are admin-only.
DROP POLICY IF EXISTS "Anyone can upload product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins can upload product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins can update product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins can delete product images" ON storage.objects;

CREATE POLICY "Admins can upload product images"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'products'
  AND public.has_role(auth.uid(), 'admin')
);

CREATE POLICY "Admins can update product images"
ON storage.objects
FOR UPDATE
TO authenticated
USING (
  bucket_id = 'products'
  AND public.has_role(auth.uid(), 'admin')
)
WITH CHECK (
  bucket_id = 'products'
  AND public.has_role(auth.uid(), 'admin')
);

CREATE POLICY "Admins can delete product images"
ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'products'
  AND public.has_role(auth.uid(), 'admin')
);
