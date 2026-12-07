# AiSensy: owner report templates (nightly reports to the business owner)

Create these 4 templates in the AiSensy project that sends for the business
(Siddhivinayak's AiSensy account, the same one `soft_reminder_pdf_v1` etc. live in).
Then create one **API campaign** per template with exactly the campaign name below.

Common settings for all 4:

- **Category:** Utility
- **Language:** English
- **Template type / header:** Document (PDF). The backend attaches the report PDF.
- **Sample document:** upload any PDF (only needed for Meta's review).
- **Buttons:** none
- Variables must keep this exact order. The backend fills them in this order.

---

## 1. Positive report

- Template name: `owner_positive_report_v1`
- API campaign name: `owner_positive_report_v1`

Body:

```
Hello Sir,

Here is today's *Positive Report* for *{{1}}* as on {{2}}.

Customers responding well: *{{3}}*
Total amount: *₹{{4}}*

These customers are willing to pay or have promised a payment date. The complete party-wise list is attached as a PDF.

Regards,
PraecisAI
```

Sample values: `{{1}}` Siddhivinayak Vanities LLP · `{{2}}` 07-12-2026 · `{{3}}` 8 · `{{4}}` 19,86,890

---

## 2. Negative report

- Template name: `owner_negative_report_v1`
- API campaign name: `owner_negative_report_v1`

Body:

```
Hello Sir,

Here is today's *Negative Report* for *{{1}}* as on {{2}}.

Customers who need your personal follow-up: *{{3}}*
Total amount: *₹{{4}}*
Reasons: {{5}}

The AI calls are not able to recover these customers. The complete party-wise list is attached as a PDF.

Regards,
PraecisAI
```

Sample values: `{{1}}` Siddhivinayak Vanities LLP · `{{2}}` 07-12-2026 · `{{3}}` 19 · `{{4}}` 65,93,870 · `{{5}}` Refused to pay: 6 · No answer on 7+ calls in a row: 13

---

## 3. Escalation report

- Template name: `owner_escalation_report_v1`
- API campaign name: `owner_escalation_report_v1`

Body:

```
Hello Sir,

Here is today's *Escalation Report* for *{{1}}* as on {{2}}.

Parties in the Escalation range: *{{3}}*
Total amount: *₹{{4}}*

These are the oldest unpaid bills. The PDF attached has every party with their bill age and call history.

Regards,
PraecisAI
```

Sample values: `{{1}}` Siddhivinayak Vanities LLP · `{{2}}` 07-12-2026 · `{{3}}` 145 · `{{4}}` 2,99,28,185

---

## 4. Segment overview

- Template name: `owner_segment_overview_v1`
- API campaign name: `owner_segment_overview_v1`

Body:

```
Hello Sir,

Here is today's *Segment Overview* for *{{1}}* as on {{2}}.

Total parties with outstanding: *{{3}}*
Total outstanding: *₹{{4}}*

Segment wise: {{5}}

The PDF attached has every party in each segment.

Regards,
PraecisAI
```

Sample values: `{{1}}` Siddhivinayak Vanities LLP · `{{2}}` 07-12-2026 · `{{3}}` 173 · `{{4}}` 3,60,77,195 · `{{5}}` Soft Reminder: 10 (₹12,40,000) · Escalation: 145 (₹2,99,28,185)

---

## If a name is already taken

Use another name (e.g. `_v2`) and set the matching env var on Railway:

| Report | Env var |
| --- | --- |
| Positive | `AISENSY_CAMPAIGN_OWNER_POSITIVE` |
| Negative | `AISENSY_CAMPAIGN_OWNER_NEGATIVE` |
| Escalation | `AISENSY_CAMPAIGN_OWNER_ESCALATION` |
| Overview | `AISENSY_CAMPAIGN_OWNER_OVERVIEW` |

## Switching it on

1. Wait until all 4 templates show **Approved** and the 4 API campaigns show **Live**.
2. /admin → Tenants → the business → **Owner WhatsApp reports** card.
3. Enter the owner number(s), pick the time (default 10:00 PM), tick the reports, switch it on, **Save**.
4. Press **Send now** once to test. The card shows "Last run: sent X/Y" or the AiSensy error.
