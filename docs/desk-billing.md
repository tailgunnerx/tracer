# Desk time and billing settings

Under Admin → Time & billing settings, a non-demo Desk admin can save one configuration for the Desk installation. The gateway stores it in SQLite. Each sign-in or reload reads the latest saved revision. Reloading also clears unsaved drafts and all preview time entries. A conflicting save leaves the newer server revision intact.

Only admins receive rate amounts. Staff receive default activity names and their own applicable activities. Keep sensitive information out of custom field labels, choices and defaults.

## Optional ERPNext import

Set these environment variables on the ticketing gateway using the deployment secret manager, then restart the gateway.

- `DESK_ERPNEXT_URL` is the HTTPS site origin, such as `https://erp.example.org`.
- `DESK_ERPNEXT_TOKEN` is the [Frappe API key and secret](https://docs.frappe.io/framework/user/en/api/rest) in `api_key:api_secret` format. Use a dedicated account with read permission for Projects Settings.

Choose **Import ERPNext project settings**. Check the two overlap exceptions and the sales invoice flag, then choose **Save team settings**. The gateway reads the [Projects Settings singleton](https://github.com/frappe/erpnext/blob/version-16/erpnext/projects/doctype/projects_settings/projects_settings.json) on demand. It does not import rates, employees or custom fields. Import failures leave the draft unchanged.

No timesheets, approvals, invoices or settings are written to ERPNext. Desk time entries and approvals remain browser previews.
