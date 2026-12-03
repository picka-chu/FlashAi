-- Free trial entitlement: 5 credits/day for the first 7 days, 2 picks per analysis.
-- The credit grant itself is code-driven (PLAN_CONFIG / FREE_OFFER). This
-- migration only refreshes the seeded support FAQ copy so the in-app help no
-- longer quotes the old 3-credit daily-refill model or outdated pass amounts.

UPDATE public.faqs
SET answer = 'Free includes 5 credits per day for the first 7 days (2 picks per analysis); after that only purchased credits remain. Match Day Pass gives 1 credit valid for 1 day. 7-Day Pass gives 6 credits valid for 7 days. 30-Day Basic gives 16 credits valid for 30 days. 30-Day Pro gives 31 credits valid for 30 days with live analysis and up to 6 bet-slip images. Standalone credit packs (20/50/100/250 credits) never expire. All passes are fixed-price in local currency and expire at the end of the period.'
WHERE question = 'What are the differences between the plans?';

UPDATE public.faqs
SET answer = 'Buy a Match Day Pass, 7-Day Pass, 30-Day Basic, or 30-Day Pro, or top up with a standalone credit pack (20/50/100/250 credits). You can also earn bonus credits through the referral program. Nothing renews automatically.'
WHERE question = 'How do I get more credits?';

-- Fresh installs: insert the corrected rows when no seed exists yet.
INSERT INTO public.faqs (question, answer, category)
SELECT * FROM (
  VALUES
    ('What are the differences between the plans?', 'Free includes 5 credits per day for the first 7 days (2 picks per analysis); after that only purchased credits remain. Match Day Pass gives 1 credit valid for 1 day. 7-Day Pass gives 6 credits valid for 7 days. 30-Day Basic gives 16 credits valid for 30 days. 30-Day Pro gives 31 credits valid for 30 days with live analysis and up to 6 bet-slip images. Standalone credit packs (20/50/100/250 credits) never expire. All passes are fixed-price in local currency and expire at the end of the period.', 'subscription'),
    ('How do I get more credits?', 'Buy a Match Day Pass, 7-Day Pass, 30-Day Basic, or 30-Day Pro, or top up with a standalone credit pack (20/50/100/250 credits). You can also earn bonus credits through the referral program. Nothing renews automatically.', 'general')
) AS seed(question, answer, category)
WHERE NOT EXISTS (SELECT 1 FROM public.faqs f WHERE f.question = seed.question);
