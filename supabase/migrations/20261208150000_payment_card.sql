-- Payments can now be recorded as "card": a card or bank payment the customer made
-- through the owner's pay link (4Front), which the owner marks paid by hand.
-- This only allows one more value. Existing rows are untouched.

alter table public.payments drop constraint if exists payments_method_check;
alter table public.payments
  add constraint payments_method_check check (method in ('paypal', 'cash', 'check', 'card'));
