# Security

Faro runs on your Mac with a lot of reach: it browses for you, uses your apps, reads your mail, holds your passwords
and cards in its Vault, reads your budget if you connect YNAB or PocketSmith, and answers your iPhone or iPad through a
private tunnel.
If you find a way to abuse any of that, please tell me privately.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately on GitHub:
[**Report a vulnerability**](https://github.com/luumlabs/faro/security/advisories/new) (the *Security* tab of this
repository). Include what you found, how to reproduce it, the Faro version (or the commit you built), your macOS and,
if it matters, your iOS version, and what an attacker could do with it.

I'll reply as soon as I can, keep you posted while I work on a fix, and credit you in the release notes if you'd like.
Please allow a reasonable amount of time for the fix to ship before you talk about it publicly.

Never include real keys, passwords, codes or personal data in a report: a description, a made-up example or a
redacted log is enough.

## Supported versions

Faro is in early access. Only the latest code on the `main` branch and the latest signed release of the Mac app get
security fixes.

## In scope

Faro and everything in this repository: the server, the Mac app, the iPhone and iPad app and the native helpers. For
example:

- the model, a web page, an email, a document or a connector getting Faro to do what the permission gate should have
  stopped (paying, sending, deleting, signing in) or to carry your data out;
- a password, a card, an API key, a token, or a one-time code you type into a page yourself, reaching the model, a
  log, a page it should not reach, or another app (Faro reading the codes that arrive in your mail or Messages is by
  design);
- a device that is not yours getting through the private tunnel, or a paired device widening what Faro may do without
  the Face ID or Touch ID proof;
- the terminal, a plugin or a local connector getting out of the sandbox, or into the Keychain or Faro's own database
  or secrets;
- the installed app running files that are not the ones it was built with, or installing an update that didn't come
  from this project.

Problems in model providers, Tailscale, Apple's apps, Proton or other third-party services should go to their owners.

## Backups and deletion

Incognito messages live in the local database while their chat is open and are removed when it ends. Time Machine,
APFS snapshots and other backup tools can copy the database, media, previews and logs during that time. Forgetting,
closing an incognito chat or erasing Faro's data cannot remove those external copies. Faro does not automatically
exclude its data folder from Time Machine. Choose backup exclusions and retention yourself; deleting Faro's working
data or its own scrubbed backups does not delete a backup tool's history.

## Uninstalling Faro

First remove optional locked-screen access in *Settings › This Mac › Use the Mac with the screen locked*. It installs
`FaroLockService`, `FaroLockInstaller` and `Faro Guardian.app` (shield and watchdog) under
`/Library/Application Support/Faro/LockedUse`, the LaunchDaemon
`/Library/LaunchDaemons/com.faro.locked-use.broker.plist` and the plug-in
`/Library/Security/SecurityAgentPlugins/FaroLockAuth.bundle`. The administrator staging directory is
`/Library/Application Support/FaroLockedUseStaging`. It saves the previous `system.login.screensaver` rule and adds
`com.faro.locked-use.remote` and `com.faro.locked-use.load-check` rights. It does not change FileVault's boot login.

Deleting Faro.app leaves these system components installed. If the app is gone, use the installed recovery tool:

```bash
sudo "/Library/Application Support/Faro/LockedUse/FaroLockInstaller" recover
```

The tool drains active work, restores the recorded authentication policy and removes its own rights, daemon,
plug-in and components. A changed policy or unreleased work can prevent recovery; keep the installation intact and
reinstall the same signed Faro version to use its recovery panel. Do not reset the authorization database or delete
the plug-in manually. macOS removes its own staged plug-in cache. The staging directory may retain its installation
lock file; it is not a running service. [Native recovery details](native/locked-use/README.md#removal-and-recovery).

After quitting Faro:

- Disable its login item in *System Settings › General › Login Items & Extensions*.
- If you installed the stay-running supervisor, run `bash scripts/uninstall-supervisor.sh` from a source checkout.
  Without a checkout, these commands remove only that supervisor (logs remain):

  ```bash
  launchctl bootout "gui/$(id -u)/com.faro.desktop.supervisor"
  rm -f "$HOME/Library/LaunchAgents/com.faro.desktop.supervisor.plist"
  rm -f "$HOME/Library/Application Support/Faro/stay-running"
  rm -rf "$HOME/Library/Application Support/Faro/supervisor"
  ```

  `bootout` can report that the service was already unloaded; the remaining commands remove its files.
- To discard saved data, delete `~/Library/Application Support/Faro` in Finder. This includes conversations,
  encrypted secrets, models, logs and private-tunnel state; deleting it disconnects this Mac from your phone.
- The login Keychain item **Faro Safe Storage** remains separately. Delete it in Keychain Access only after discarding
  any encrypted Faro data you intend to restore; that data needs the key. Other software's backups remain subject to
  their own retention policy, as described above.
