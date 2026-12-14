# eX Construction LC booking

Customers describe a job, get an itemized quote from your rate sheet, hold a time for 24 hours, and pay. You see the day's route by crew, the review queue, and every rate.

The first time you run it on your own computer, it does not need any paid account. Quotes, the service-area ZIP list, invoices starting at 1000, and sample sign-in all work from a file on that computer. Emails print in the terminal. The Pay button records a demo payment. Road miles are straight-line distance times 1.25 until you add a free routing key.

Do not put that demo mode on the internet. Sample sign-in would let a stranger open the owner screen. Connect the free Supabase project first, then deploy. Once `NODE_ENV` is `production`, or the Supabase URL, anon key, and service role key are set, the sample buttons disappear unless you explicitly set `DEMO_MODE=true`. Leave that unset on the public site.

## Run it on your computer

1. Install Node.js 20 or newer from [https://nodejs.org](https://nodejs.org).
2. Open a terminal in this folder.
3. Run `npm install`.
4. Run `npm run dev`.
5. Open [http://127.0.0.1:43123](http://127.0.0.1:43123).

On the sign-in page, use the sample buttons: **Sample customer**, **Worker A**, and **Dale (owner)**. The sample customer already has a Cadillac billing address, so you can request a quote immediately.

Sample crews are named Crew 1 and Crew 2, with workers labeled “(sample)”. Rename or delete them under **Rates** after you sign in as the owner.

To check the pricing rules on their own, run `npm test`.

## Connect your free Supabase project

Supabase is the database and the sign-in system. The free project is enough. It pauses after about a week of no use. Open the Supabase site once in a while, or the booking site will sleep until you wake the project.

1. Create a free account at [https://supabase.com](https://supabase.com) and create a new project. Pick a region close to Michigan. Save the database password somewhere safe.
2. In the project, open **SQL Editor**, then **New query**.
3. Open the file `supabase/migrations/20261026120000_init.sql` from this folder, copy the whole file, paste it into the query, and run it. You should see success.
4. Do the same with `supabase/migrations/20261026120100_seed_zips.sql`. That loads the 161 ZIP codes. Run it second. Running it twice is safe.
5. Do the same with `supabase/migrations/20261026140000_cost_library.sql`. That loads the 37-job cost library for work that is not on the rate sheet. Run it third. Running it twice will not overwrite prices you already changed.
6. Do the same with `supabase/migrations/20261027120000_ai_usage.sql`. That stores the daily AI quote counts and the IP limits. Run it after the cost library. Running it twice is safe.
7. Do the same with `supabase/migrations/20261028120000_leads.sql`. That stores the leads from the public price page. Running it twice is safe.
8. Do the same with `supabase/migrations/20261030230000_multi_day.sql`. That lets a job reserve the crew for several days and gives phone jobs their invoice number right away. Running it twice is safe.
9. Still in the SQL Editor, run this with your real email:

```sql
update public.app_settings
set owner_email = 'you@your-email.com'
where id = 1;
```

The first person who signs up with that exact email becomes the owner. Everyone else becomes a customer, unless their email matches a worker you already added.

10. Open **Authentication**, then **Providers**, then **Email**. Turn **Confirm email** off. If it stays on, new accounts cannot sign in until they click a message, and the free email setup is easy to get wrong.
11. Open **Project Settings**, then **API**. Copy three values:
   - Project URL
   - `anon` public key
   - `service_role` secret key

The service role key can read every job. It stays in `.env.local` on the server. Never paste it into a web page or a public chat.

12. In this folder, copy `.env.example` to a new file named `.env.local`. Fill in:

```
NEXT_PUBLIC_SUPABASE_URL=the project URL
NEXT_PUBLIC_SUPABASE_ANON_KEY=the anon key
SUPABASE_SERVICE_ROLE_KEY=the service_role key
OWNER_EMAIL=the same email you put in the SQL update
NEXT_PUBLIC_APP_URL=http://127.0.0.1:43123
```

13. Stop the app (Ctrl+C) and run `npm run dev` again.
14. Open the site and create an account with that owner email. You should land on the day-route screen, not the customer job list.

If you already created the account before setting `owner_email`, you are a customer. In the SQL Editor run, with your user id from **Authentication → Users**:

```sql
update public.profiles set role = 'owner' where email = 'you@your-email.com';
```

Workers: add them under **Rates** with their email and a password. They can then sign in. On Supabase, a person who signs up later with a worker's email is also linked to that worker.

### Forgot password

The sign-in page has a **Forgot your password?** link. On the live site it asks Supabase to email a recovery link; the link comes back to `/auth/confirm`, which signs the person in and sends them to `/reset` to choose a new password. Two Supabase settings make it work:

1. **Authentication → URL Configuration**: set **Site URL** to the live address (`https://project-3u2ad.vercel.app`) and add `https://project-3u2ad.vercel.app/**` under **Redirect URLs**. Without this, Supabase sends people to the wrong address.
2. Until a custom SMTP server is set, Supabase's own mailer only delivers to the email addresses of your Supabase team (and only about 2 an hour). That is fine for you; customers will get "we couldn't send a reset email" until you connect SMTP. Resend's free tier includes SMTP: in Supabase open **Authentication → SMTP Settings**, turn on custom SMTP, host `smtp.resend.com`, port `465`, user `resend`, password = your Resend API key, sender = the same verified address you use for `RESEND_FROM_EMAIL`.

Once Resend is connected (`RESEND_API_KEY`), the app sends the reset email itself (`lib/reset-email.ts`): it asks Supabase for a one-time recovery token and emails a link to `/reset/open`, where a **Set a new password** button swaps the token for a session. That link works in any browser (the Gmail app's built-in viewer included), a mail scanner opening it can't use it up, the time is in the subject so mail apps don't fold repeat requests together, and the link is never stored in the email queue. Asking again cancels older links; one address gets at most 5 reset emails an hour. If that send fails, the app falls back to Supabase's own mailer, whose link has to be opened in the same browser that asked. Locked out yourself with no email set up? In the SQL Editor:

```sql
update auth.users
set encrypted_password = crypt('a-new-password', gen_salt('bf'))
where email = 'you@your-email.com';
```

On the saved-file demo there is no mailer, so the reset link prints in the terminal like every other email.

Photos use a private bucket named `job-photos`. The first SQL file creates it. If that step prints a notice instead, open **Storage** and create a private bucket with that exact name.

### Crew invites

On the Rates page, **Invite a crew member** takes just a phone number or an email, plus the crew. The person opens the link and fills in their own name, email and password (`/join`), then lands on their crew page.

- An email invite is sent through Resend. A phone invite comes back as a link with a **Text it** button: the site sends no texts, the owner's own phone does.
- Nothing is stored for an invite. The link is signed (`lib/invites.ts`, keyed from `SUPABASE_SERVICE_ROLE_KEY`), runs out after 3 days, and works once because the new crew member takes the invite's id. There is no list of pending invites and no cancel button; to re-send, make a new invite.
- The join form never changes the password of an email that already has an account. That person signs in first and joins with the account they have (`lib/services/crew-join.ts`).
- The owner gets a notice for every join, with a reminder to remove anyone they don't know.
- No database change.

### Crew hours

A crew member adds their own hours from their crew page: **Add hours to a job** lists every job in the app that is going ahead, today's first, and they pick the one they worked on. The job does not have to be on their crew, or have a crew at all, so finished work written up as an invoice and a job with no time held yet are both in the list. The rule is `hoursRefusal()` in `lib/domain/hours.ts`: a job the owner added takes hours from the moment it is added; a job a customer started on the website takes hours once they have picked a time; a cancelled, declined or referred job never does. The list goes back two months (`lib/domain/job-pick.ts`). Receipts use the same list.

Picking a job from the list shows the work, the address and the day, nothing else. A crew member can still open a job's page only when their own crew is on it.

The owner gets an email each time a crew member logs hours, on a job or as shop time, and each time one takes hours back off: who, how many, which day, which job, their note, and their total for that week so far (`hoursEmail()` in `lib/services/hours.ts`). It goes to the same inbox as the other owner emails and puts nothing in the Queue. Hours the owner enters send nothing.

### Crew leads

The owner can make a crew member the **lead** of the crew they are on: a tick box on that worker under Rates → Workers. Needs `supabase/migrations/20261125160000_crew_lead.sql`; until it is run the box can't be saved and everything else about a worker still saves.

- A lead gets a page for their crew (`/worker/crew`, a button on their crew page): a week of each person's hours with the rate and pay on each entry.
- A lead can add hours and shop time for someone on their crew, change the hours on an entry, and remove one, including hours that already have pay on them. The pay follows: it is worked out again at the same rate, or removed with the hours. The owner is emailed each time, and the email says who did it and whose hours they are.
- A lead can send the crew invite. The crew is always their own.
- A lead never sees another crew, a payment, what anyone is still owed, or the rate list, and can't set or change a rate. What a lead may see is decided in one place on the server (`lib/services/crew-week.ts`), and who a lead may act for in another (`lib/services/lead.ts`).
- A crew member can take back their own hours when the rate on them was only filled in from the rate list. Hours the owner priced himself stay locked to everyone but the owner and that person's lead.

### Crew pay

The owner's **Pay** page (`/owner/pay`) keeps what each person earned, what they have been paid, and what is still owed. Only the owner can see it. The crew never sees rates or pay.

- The crew logs hours and never sees a rate. Each entry gets its rate from the owner's **rate list** as it is logged, and keeps it: changing the list later never changes hours already logged. Hours the list doesn't cover wait on the Pay page for the owner to set a rate, with their last rate on that job offered as a starting point and a tick box to remember it. Pay is hours times rate. A rate of 0 means tracked, not paid. The owner's own hours never wait for a rate.
- The **rate list** (`/owner/pay/rates`) holds, for each person, a usual rate, a shop time rate, and a rate for any job where it differs. Job hours take the job's rate, else the usual rate. Shop time takes the person's shop rate, else the default shop time rate (one box at the top of the page, so someone new never starts blank), and never the usual rate. A blank means "ask me". There are no date ranges, because each entry carries its own rate. Needs `supabase/migrations/20261124150000_crew_rates.sql`; until it is run there is no list and every rate is set by hand.
- **Flat pay** is pay that isn't by the hour: a flat amount for a job, a split, a bonus.
- **Payments** record money the owner paid someone, and optionally how (cash, PayPal, check, other). The money moves outside the app.
- Someone who isn't on the crew list (a helper for a day, a past worker) can be added by name only: no sign-in, not on the schedule.
- Once a rate is set on hours, the crew member can't remove them. The owner can, and the pay line goes with them.
- Someone with pay or payments on record can't be removed from the crew list (Rates page). Untick Active instead.

Pay lives in its own table, `crew_pay`, which has no client policies. It is deliberately **not** stored on the job record: a job's customer and crew can read that row, so a rate there would be readable by them. Needs `supabase/migrations/20261124120000_crew_pay.sql`; until it is run the Pay page says so. Rules are in `lib/domain/pay.ts`, the writes in `lib/services/pay.ts`.

**Loading records kept outside the app** (`/owner/pay/load`, linked from the Pay page). The owner chooses a CSV file, or pastes it, with the columns `date, worker, job, job_number, hours, rate, pay, note`. A payment is a line with `payment` in the job column and the amount in `pay`; a line with pay and no rate is a flat amount; a line with hours and nothing else is tracked at no pay. **Check the file** shows what loading would do and saves nothing: who each name is (a guess the owner can change, or "add by name"), which job numbers match an invoice number in the app, and what everyone would be owed. **Load** then saves it.

- Hours already logged on the site get the file's rate put on them, not a second entry. A rate the owner already set, or a payment he already recorded, is left alone.
- The file's pay amount is kept as written, not worked out again.
- Loading again replaces everything loaded before, so a newer file never doubles an older one. "Undo a load" takes all loaded lines off and leaves what was entered on the site.
- Nothing loads if any line can't be read.
- Loaded hours are pay lines that carry their hours. They are not added to the weekly Hours page.

**Never commit a records file to this repository.** It is public, and the file holds people's pay. The reader is `lib/domain/pay-load.ts`, the load `lib/services/pay-load.ts`.

Shop time and receipts (crew page, owner's Hours and Receipts pages) need `supabase/migrations/20261121120000_crew_log.sql`.

## Turn on email (Resend, free tier)

Until this is set, every email is printed in the terminal and saved in the owner queue under **Email log**.

1. Create a free account at [https://resend.com](https://resend.com).
2. Create an API key and put it in `.env.local` as `RESEND_API_KEY`.
3. On the free plan, Resend will only deliver to your own Resend login email until you verify a domain. Verifying a domain is free. Add the domain in Resend, then set `RESEND_FROM_EMAIL` to something like `eX Construction LC <jobs@your-domain.com>`.
4. Set **Email for owner notices** on the Rates screen to the inbox you actually read.

Restart `npm run dev` after changing `.env.local`.

Customer messages: booking confirmation with the pay link, receipts, the approval request, cancellation, and refund. Owner messages: a worker marks a job done, any payment, a cancellation request, and a finished job that is not approved yet. The same events appear in **Queue**.

## Take payments through your 4Front pay link

Instead of PayPal, customers can pay by card or bank transfer on a payment page your bank gives you (4Front Credit Union's pay link). The money lands in your 4Front account.

1. Sign in as the owner and open **Rates**. In **Taking payments online**, paste the link into **4Front pay link** and save. It has to be an `https://` address.
2. From then on every Pay button says **Pay $X by card or bank** and opens that page in a new tab. Under the button the customer sees what to do on that page, in the page's own words: the amount to type in, leave Payment schedule on One-time payment, their email in Email for receipt, and their invoice number in "What is this payment for?". PayPal is hidden everywhere while a link is saved, and a PayPal checkout started from a page left open is refused before anything is charged.
3. A payment made there does **not** mark itself. The page belongs to the bank and nothing comes back from it. When the payment shows in 4Front, open the job and tap **Mark card paid** (or use the **Part payment** spot with **Card** for any other amount). The customer gets the usual receipt and the job moves on exactly as it does for cash or a check.
4. A held time is still released when its hold runs out, so mark a payment as soon as you see it. The "time held" notice in your Queue reminds you.
5. To go back to PayPal, clear the box and save.

Refunds on a job paid this way are sent by you (from 4Front, or by check) and then marked with **Mark refund sent**; the customer's emails say "refunded", not "through PayPal".

The database needs `supabase/migrations/20261208150000_payment_card.sql` run once, which lets a payment be saved as "card".

## Turn on PayPal

PayPal standard checkout has no monthly fee. PayPal keeps a percentage of each payment. That is how PayPal works. This app does not use PayPal Pro or their monthly invoicing product.

1. Create a PayPal business account if you do not have one.
2. Open the [PayPal Developer Dashboard](https://developer.paypal.com/dashboard/) and create an app.
3. Start with the **Sandbox** client id and secret. Put them in `.env.local`:

```
PAYPAL_CLIENT_ID=
PAYPAL_CLIENT_SECRET=
PAYPAL_ENV=sandbox
```

4. Restart the app. The job page shows **Pay** instead of the demo button, and the customer's link shows **Pay** with the amount.
5. Pay with a sandbox personal account. You should come back to the job, see a receipt, and the time should be booked.
6. When you are ready for real customers, create **Live** credentials, set `PAYPAL_ENV=live`, and set `NEXT_PUBLIC_APP_URL` to the public site address, including `https://`. PayPal sends the customer back to that address.

You can still mark a job paid by cash or check. Those buttons are only on your owner view.

Invoices are numbered 1000, 1001, 1002, and so on. The number comes from the database and is not reused when a save fails.

Refunds are not sent automatically. The app tells you the amount. You refund it in PayPal (or by hand for cash and check), then click **Mark refund sent**.

## How unlisted jobs are priced

Painting, TV mounting, blinds, furniture assembly, yard cleanup, cleaning, drain clearing, industrial machine repair, and hire-a-helper still use the rate sheet. Those numbers are unchanged.

### Industrial machine repair

- Hourly: $95 an hour, the owner's number (Dec 1, 2026). It is **Industrial machine repair ($/hr)** under **Rates**, on the Machine repair tab. Settings saved before this job existed read as $95.
- The customer books whole hours, 1 to 8 (`machineHours` in `lib/domain/pricing.ts`). One person is scheduled for that time.
- Travel is the regular charge everywhere, Cadillac included. Only drain clearing has the no-travel rule.
- The other general rules apply as they do to every job: the minimum job charge (one hour comes to the minimum before travel), the area charge, the rush charge, and material pickup.
- The price is labor. The quote says it covers labor, not parts, and that we talk with the customer first if the repair needs parts or more time.
- Adding time or parts: before work starts, the usual price change on the job page works. Once work has started the app cannot add to a booked job, so the extra goes out as its own finished-work invoice from **Add a job** (service: Industrial machine repair).
- License screen: electrical, gas, and plumbing words still send a machine job to the owner. The building words (deck, beam, roof, concrete) are not read for it, because the work is on a machine, not the building.
- Contract: treated like the other listed jobs. Under $600 prints the standard "under that amount" line; $600 or more prints that the builder rule does not apply to this kind of work.

### Order of the job lists

Household cleaning is last in every list of jobs: the price page buttons, the home card sentence, the Add a job list, and the main site's cards and form. The owner asked for this on Dec 1, 2026. "Something else" (or "Other") still closes the lists that have it.

### The cost library

Anything else is priced from the cost library under **Library**:

- The quote uses the high end of each matching range. A ZIP starting with 496 takes 4% off a national figure. A ZIP starting with 497 takes 5% off. A local Michigan range is used as printed, with no extra discount.
- The quote cannot go below your hourly rate times the estimated hours times 1.25, plus estimated materials. Travel and the area premium are added after that. The customer pays whichever is higher, the library price or that floor, and never less than the job minimum.
- If the description is vague, or the match is not confident, the job waits for you. The customer does not see a price range. You still see the range and any referral estimate. They see that you are reviewing it and will send one firm price, usually within 1 business day, and they approve that price before anything is booked or paid.
- Licensed trades and builder work start as refer-out. A builder-scope total of $600 or more also waits for you, even if you flip that switch on. You can release a job with **No license needed** when you have looked at it.

The model only picks library items, quantities, hours, materials, and whether it is confident. The dollar amount is calculated in the app. Unlisted jobs ask Claude first, then OpenAI, then the keyword matcher. With neither key, the same rules run from keywords in the description.

The Rates screen caps model calls at 100 a day and 10 per customer a day. Those two numbers are limits, not prices. Set either one to 0 to stop model calls. Past the cap, listed jobs still use the rate sheet. Unlisted jobs use the keyword library and wait for you. Today’s count is on that same Rates screen and resets at midnight Eastern.

## Turn on the AI match (optional)

Listed services can still get a short note from the description. That note uses OpenAI (`gpt-4.1-mini`). Unlisted jobs use Claude to pick library items, then OpenAI if Claude is unavailable, then keywords. No model sets a dollar amount. If both keys are missing or the calls fail, the quote still works.

1. Create an Anthropic key and set `ANTHROPIC_API_KEY`. Leave `ANTHROPIC_MODEL=claude-sonnet-5-5` unless you want a different Claude model.
2. Create an OpenAI key at [https://platform.openai.com](https://platform.openai.com). Put a spending limit on it.
3. Set `OPENAI_API_KEY` in `.env.local`. Leave `OPENAI_MODEL=gpt-4.1-mini` unless you want a different model. Listed jobs use this key. Unlisted jobs use it only when Claude does not answer.

## The paste box on Add a job

On **Add a job**, the owner can paste a customer's message or type the job in his own words and tap **Fill in the form**.

- With `ANTHROPIC_API_KEY` set (or `OPENAI_API_KEY`, used when Claude does not answer), the model reads the note and fills in the customer, the work, a short title, and the price if the note states one. It uses `claude-haiku-5-5` unless `ANTHROPIC_PASTE_MODEL` names another model.
- Every value is checked against the note before the form is touched. A phone, email, ZIP, address, name or dollar amount that is not written in the note is not filled in. It goes to the bottom of Details under "Not sure about:", along with anything the model was unsure of. Details prints on the agreement, so those lines are for the owner to fix or delete.
- The model never sets or changes a price. It only copies one the note states.
- An address in the note goes to the job site address, with its ZIP on the same line. It goes to the billing address only when the note says it is for billing ("bill to", "mailing address"). Under the billing boxes, **Move address to job site** moves a billing address and its ZIP down to the job site address in one tap.
- With no key, a failed call, or more than 60 reads in an hour, the built-in reader fills in the contact details the way it always has. Nothing is saved until **Add the job**.
- **Returning customer.** The box stays on the form after a returning customer is picked. The note is then read for the job only: the job site, title, Details, price and the rest of the work get filled in, and the customer's name, phone, email and billing address are never touched (saving the form would write a change to their account). The model is told a customer is already picked, to put the store or business name and its location number at the front of the job site line, and to start Details with any work order or PO number. A different name, phone, email or billing address found in the note is not filled in; it is listed under "Not sure about:" so nothing is lost. The built-in reader puts the address it finds on the job site line. The customer's saved details are not sent to the model.
- The owner page's status card shows whether an AI key is set. These reads do not count against the daily AI quote caps on the Rates screen.

## Road miles (optional)

Travel is $1 per one-way mile with a $50 minimum, unless you change those numbers. The first stop of a crew's day is measured from the shop (1339 N Mitchell St, Cadillac, by default). Later stops are measured from that crew's previous job. A paid job keeps its travel number even if you move the crew.

Without a routing key, miles are straight-line distance times the road factor (1.25). ZIP codes that have no map point use the miles column in the ZIP table the same way.

For real road miles, create a free key at [https://openrouteservice.org](https://openrouteservice.org) and set `ORS_API_KEY`. The free key has a daily limit, which is enough for this booking volume. Leave `OSRM_BASE_URL` blank unless you are running your own road-routing server.

Addresses are looked up with the free OpenStreetMap search. If that lookup fails, the ZIP center is used.

## Deploying to Vercel

This app is set up for Vercel’s free Hobby plan, with Supabase as the database. Do this only after the SQL files have been run and you have signed in once as the owner on your computer. A deploy without the Supabase keys shows a “not connected” page on purpose.

Sample one-click sign-in stays off on Vercel. It turns off when `NODE_ENV` is `production` or when the Supabase URL, anon key, and service role key are all set. Leave `DEMO_MODE` unset. Setting `DEMO_MODE=true` turns the sample buttons back on, which you do not want on the public site.

1. Push this folder to a Git host Vercel can read.
2. In Vercel, import the repository. Framework preset: Next.js. The build command is `npm run build`.
3. Add these environment variables. Mark the secret ones as sensitive.

Required:

- `NEXT_PUBLIC_SUPABASE_URL` — Project URL from Supabase → Project Settings → API
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` — the anon public key
- `SUPABASE_SERVICE_ROLE_KEY` — the service_role secret. Server only. Never put it in a page or a public chat.
- `ANTHROPIC_API_KEY` — unlisted jobs ask Claude first, inside the daily caps on the Rates screen (100 calls a day and 10 per customer, until you change them)
- `OPENAI_API_KEY` — listed jobs use this for the short note. Unlisted jobs use it when Claude does not answer. Same daily caps, one count per quote.
- `OWNER_EMAIL` — the same email you set as the owner
- `NEXT_PUBLIC_APP_URL` — the `https://` address Vercel gives you, or your custom domain. PayPal sends customers back here.

Optional:

- `RESEND_API_KEY` and `RESEND_FROM_EMAIL` — live email. Without them, messages stay in the owner queue and are not delivered.
- `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and `PAYPAL_ENV` (`sandbox` or `live`)
- `ORS_API_KEY` — real road miles. Without it, travel uses straight-line distance times 1.25.
- `OPENAI_MODEL` — leave as `gpt-4.1-mini` unless you want a different model for listed-job notes and the unlisted fallback.
- `ANTHROPIC_MODEL` — leave as `claude-sonnet-5-5` unless you want a different Claude model for unlisted jobs.
- `ANTHROPIC_PASTE_MODEL` — leave unset for `claude-haiku-5-5`, the small model that reads the paste box on Add a job.

4. In Supabase, open **Authentication → URL configuration**. Set **Site URL** to the Vercel `https://` domain. Add that same domain under **Redirect URLs**, including `https://your-app.vercel.app/**`. Sign-in fails if these still point at localhost.
5. Deploy, open the site, and sign in with the owner email and password. The sample buttons should not be on the sign-in page.
6. On **Rates**, the AI quotes card shows how many model calls have been used today. When the cap is hit, listed jobs still quote from the rate sheet. Unlisted jobs use the keyword library and wait for you.

Run `supabase/migrations/20261027120000_ai_usage.sql` in the SQL Editor if you have not already. That table is what the daily cap and the IP limits use.

If the Supabase free project pauses, open the Supabase dashboard and restore it. The site works again after that. No jobs are deleted by the pause.

To keep it from pausing, `vercel.json` schedules a daily call to `/api/health`, which reads one settings row. Vercel sets that up on the next deploy. If you set a `CRON_SECRET` environment variable in Vercel, the route only answers Vercel's own call.

## What you should change first

- Shop address, if it is ever not 1339 N Mitchell St. Latitude and longitude should match. The starting point is the shop’s map location.
- Every rate marked **example**. Those are public-range starting numbers, not a promise of what you charge.
- Helper rate, machine repair rate, travel, cancel fee, deposit threshold, hold hours, and the area-premium counties, if your rules change. They are editable and the booking math uses whatever you save.
- Crew names and workers. Add a password so each person can sign in.
- The email address that receives owner notices.
- The cost library switches under **Library**, when you are licensed for a trade and want it to book directly. Handyman extras start on. Trades and builder work start off.

The quote form does not ask the year the home was built. Painting quotes itself, and the crew checks the existing paint on site; if an older home needs extra prep, the on-site price change or cancel-and-refund-except-travel flow covers it. The **RRP certified** switch only matters if that question is ever added back.

## Price before sign-up, with a lead for every check

A visitor who is not signed in sees the public price page at `/book`: pick a listed service, answer its questions, enter the job address and ZIP, give a name and phone (email optional), and the price appears. No password. It uses the same rate sheet, the same address lookup, and the same travel math as a real quote, so the number matches the job page after sign-up. No AI call is made for visitors. Jobs the keyword screen flags (licensed trades) show no price, only that Dale will look first.

Bots: price checks are limited per network (40 in 10 minutes), new phone numbers are limited to 6 per network per hour, and a hidden form field that only scripts fill in rejects the check.

Every price check is saved as a lead under **Leads** in the owner menu, with the name, phone, email, job, ZIP, and the price they saw. The first check from a phone number sends an owner notice (Queue plus email); more checks from the same phone within a day update that lead instead of adding another. Once the person books, the lead links to the job.

"Book this price" keeps the answers in a one-day cookie through sign-up (or sign-in), with the name, phone, email, address, and ZIP already filled in. As soon as the account exists, the same answers become a real quote at the same address and the customer lands on the job page to pick a time. "Something else" jobs still start with an account, because the AI quote is capped per customer.

Run `supabase/migrations/20261028120000_leads.sql` in the SQL Editor once. Running it twice is safe.

## Phone jobs, contracts, and invoices

Not every job starts on the website. **Jobs → Add a job** is for the ones that come in by phone or in person: pick a returning customer or type a new one (name, phone, email, billing address), the work (a short title the customer sees, details, hours on site, people on site), and your firm price with travel included. Your price is final: the app never recalculates it, and travel is a separate line only if you split it out. The job gets its invoice number right away, and you land on its job page to pick the time from that job's real open times (the crew's hours, the drive, and the jobs already booked are figured in). Holding one assigns the closest free crew and emails the customer; **Hold it for** sets how long the hold waits for the payment (a day by default; 3 days, a week, or 2 weeks for someone paying by mail or on the day). Or tap **Email them the link to pick a time** and the customer chooses from the same open times.

A job that takes more than one day: set **How many days the job takes** and **Hours on site each day**. Pick the first day and a start time; the crew is reserved for the same hours on each consecutive working day (weekends and days off are skipped, so a 3-day job starting Friday runs Friday, Monday, Tuesday). The contract, the hold email, the day route and the crew page all show the date range. Run `supabase/migrations/20261030230000_multi_day.sql` once in the SQL Editor so the database locks every day of the run, not just the first; the same file makes phone jobs get their invoice number the moment they are saved. Running it twice is safe.

**Work that's already done.** Set **Is the work done yet?** to *Already done: send an invoice* and the date it was done. The job skips scheduling entirely: no time to pick, no crew reserved, nothing to sign. It starts at *Balance due* for the whole price (the deposit rule doesn't apply) and you land on its **Invoice** page, ready to **Email it** or copy the link. The customer pays online from the link (PayPal, or your 4Front pay link when one is saved under Rates), or you mark cash, a check or a card payment paid on the job page; either way the invoice shows the payment and the customer gets a receipt. The document is titled *Invoice*, shows the date the work was done instead of a schedule, and carries invoice terms only (price, how to pay, "if something isn't right", your workmanship promise, the licensing statement, your extra terms); paying is the acceptance. Until it's paid you can still **Fix the write-up** (including the date), give a discount, or **Void the invoice** if it was a mistake (the customer gets a "nothing is due" email if it had been sent).

If the customer has no account yet, one is created so the job has a home. You can set a temporary password for them, or leave it blank; the emailed link does everything without a sign-in. An existing customer's account is reused, and anything you typed updates their details.

**Name and phone only.** Email and billing address are optional. With no email, the account is keyed to the phone number (the same number next time is the same customer), nothing is ever emailed to them, and you text them their link from the contract or invoice page (there's a copy box). An address can be left off finished work; work to schedule still needs an address with a ZIP so the crew can get there.

The customer gets one email: the hold email when you hold a time, or the agreement email when you let them pick. Either way the link is the customer's whole job: **pick a time** (when none is held), **sign**, and **pay**, right on that page. With PayPal, PayPal brings them back to the same link and the invoice on it updates. With your 4Front pay link, the Pay button opens the bank's page and the invoice updates when you mark the payment. The link is a long secret that only ever goes to the customer's own email and only covers that one job.

Every job, however it started, has a **Contract and invoice** page (linked from the job page and the Jobs table). It is built from the job record: your business details, the customer, the work, the scheduled time, the price lines, payments received and the balance, the terms the app actually enforces (firm price, on-site changes, the hold and deposit rules, cancel fees, approval of finished work), Michigan's licensing statement worded for the license you hold, and your own workmanship promise and extra terms. The page prints as a plain document; on a phone, Print → Save as PDF.

**Discounts and fixes.** Owner tools on any live job have a **Discount** box: an amount and the reason the customer sees ("Neighbor discount"). It becomes a negative line on the price, the total and the deposit rule follow, the change is listed under price changes, and the customer gets a short email with the new price unless you untick that. On a job that's already paid, the discount comes off the balance; it can't go below what's been paid (that's a refund). Phone jobs you typed in can also be corrected (**Fix the write-up**: title, details, price, travel, and hours/days while nothing is scheduled) as long as nothing has been paid; any discount stays on.

**Part payments.** The job page's Payment card has a **Part payment** spot for you (the owner): type what the customer paid, pick cash, check or card, and tap **Record payment**. The amount comes off what's due now first, and anything past that comes off the balance; the most it takes is everything still owed on the job. The job only moves on (price locked and waiting for a time, or a held time booked) once what was due now is covered in full, so a part-paid job with no time shows a **Part paid** tag on its page and in the Jobs table. The customer gets a receipt saying what's left, their link asks only for the rest, and **Mark cash paid** / **Mark check paid** / **Mark card paid** still mark the whole amount due now. When nothing is due now but a balance is still owed (the deposit is in, or the work is underway), the same spot reads **Payment toward the balance** and takes money early, with or without a time on the schedule. The same amount by the same method twice within a minute is treated as a double tap and not added. Customers can't make part payments through PayPal, which always takes exactly what's due now. On the 4Front pay page the customer types the amount, so record whatever actually arrived. There is no undo for a recorded payment yet.

From that page you can **email the customer the link again** (queued under Queue until email is connected) or copy it to text it. The link opens without a sign-in and shows a sign-here box; typing their name records the signature with the date, the price they agreed to, and the network address. Paying to book through the site also counts as acceptance, and the page says so. You get a Queue notice when someone signs.

Fill in **Rates → On contracts and invoices** first: business name, phone, email, your Michigan license number when you have one, a workmanship promise in your own words, and any other terms. Blank fields are simply left off. The agreement text is not legal advice; have a Michigan lawyer read it once before you lean on it.

## How a job moves

1. The customer sees a price on the public page first, then creates an account with a phone number and billing address. Signed-in customers use the full form, with photos and a different job-site address if needed.
2. They pick a service, answer that service’s questions, and describe the job.
3. Painting, cleaning, mounting, assembly, drain clearing, machine repair, and hire-a-helper quote from the rate sheet immediately. Other handyman work can quote from the cost library when the description is clear and the library says we do it. The customer sees one firm price. Vague jobs, licensed trades, and builder work at $600 or more wait for you, and the customer sees no range while they wait. You confirm no license is needed, or you refer it out with a note you write yourself. When you release the quote, they approve that one price.
4. A ZIP that is not on the auto-book list also waits for you. The customer can request a time, but the 24-hour payment clock and the invoice start only after you approve the address.
5. Under $1,500 is paid in full. $1,500 or more is half down, and the leftover cent stays on the balance. The balance is due after the customer approves the finished work. The booking payment can come before or after the time is picked: paying first locks the price (travel included) and the job shows as "Paid, needs a time"; picking a time then books it outright, with no hold. Picking a time first holds it for 24 hours while the payment comes in.
6. Before work starts, cancel or reschedule keeps $50 (or whatever cancel fee you saved) and refunds the rest. If they paid that fee or less, the refund is $0.
7. On site, before work starts, you or the crew can cancel and refund everything except that job's travel charge. The usual cancel fee does not also apply. Or you can enter a new total and a short reason. The customer approves or declines. A higher price follows the same deposit rule on the new total. A lower price refunds the difference. Declining refunds everything except travel. Work cannot start while that approval is waiting, or while an extra amount from the new price is still unpaid.
8. After work starts, the customer can only request a cancellation. You approve or decline and type the refund yourself. The box starts empty on purpose.
9. The area premium (20% in Grand Traverse, Leelanau, Emmet, and Charlevoix) applies to labor and service, including helpers. It is never applied to travel.

The closest free crew is assigned automatically. A tie goes to the crew with fewer jobs that day. You can reassign. A paid job keeps its locked travel.

## Marketing site (exconstructionlc.com)

The public marketing site lives in the `marketing-site` folder: plain HTML, no build step. Netlify publishes that folder (settings are in `netlify.toml`). The booking app in the rest of this repo is deployed by Vercel. Change the marketing site on a branch, check the Netlify preview, then merge to `main` to publish.
