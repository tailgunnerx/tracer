# Desk time and billing settings

Under Admin → Time & billing settings, a non-demo Desk admin can save one configuration for the Desk installation. The gateway stores it in SQLite. Each sign-in or reload reads the latest saved revision. Reloading discards unpublished settings and unsaved form edits. A conflicting save leaves the newer server revision intact.

Only admins receive the rate configuration. Accounting sees billing rates on invoice lines. Staff receive default activity names and their own applicable activities. Keep sensitive information out of custom field labels, choices and defaults.

## Native timesheets and invoices

- Employees save quarter-hour entries against client tickets and submit each work day. Use the date picker for other days. Demo accounts use temporary browser data.
- Project Managers and admins review submitted days across the installation for the selected month. They can approve or request corrections with a reason. Nobody can review their own submission. If approval is disabled, submission completes review immediately.
- Set up activity rates and enable Accounting handoff and Include billable time in Desk invoices before submitting billable days. Submitted days retain their routing and rates. A returned day uses the current settings when resubmitted.
- Accounting and admins open **Time Entries → Invoices**. Check the client, matter, staff names and descriptions before issuing. The screen groups eligible hours by work month, company, client, matter and currency. Each invoice contains up to 1,000 lines. Rates support two decimal places and each line rounds to the nearest hundredth. Service quantities are informational. Taxes, payment collection, voids and credit notes are outside this workflow.
- Issuing permanently assigns a number and locks the included lines against reuse. Print or save a PDF from the issue month (UTC). Desk does not email invoices.
- The Desk SQLite database contains saved days, their revision history and invoice snapshots. Include this database in regular backups and verify restores.

## Optional ERPNext import

Set these environment variables on the ticketing gateway using the deployment secret manager, then restart the gateway.

- `DESK_ERPNEXT_URL` is the HTTPS site origin, such as `https://erp.example.org`.
- `DESK_ERPNEXT_TOKEN` is the [Frappe API key and secret](https://docs.frappe.io/framework/user/en/api/rest) in `api_key:api_secret` format. Use a dedicated account with read permission for Projects Settings.

Choose **Import ERPNext project settings**. Check the two overlap exceptions and the sales invoice flag, then choose **Save team settings**. The gateway reads the [Projects Settings singleton](https://github.com/frappe/erpnext/blob/version-16/erpnext/projects/doctype/projects_settings/projects_settings.json) on demand. It does not import rates, employees or custom fields. Import failures leave the draft unchanged.

No timesheets, approvals, invoices or settings are written to ERPNext.
