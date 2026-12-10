---
aliases:
    - "04 Authentication"
---

# Shell environment on macOS and Linux

The plugin imports your shell's exported environment by default on macOS and Linux. This helps Git find tools installed through Homebrew or other package managers, SSH agent sockets, and settings such as `GNUPGHOME` that work in your terminal but are missing when Obsidian is launched from the desktop.

The plugin starts your configured shell (`SHELL`, or your account's default shell) as an interactive login shell. Bash, Zsh, and Fish are supported. Their normal startup rules apply:

- Zsh reads `.zprofile` and `.zshrc`, respecting `ZDOTDIR`.
- Bash reads the first available `.bash_profile`, `.bash_login`, or `.profile`. It reads `.bashrc` only if that profile sources it.
- Fish reads its configuration snippets and `config.fish`.

The environment is cached for the Git manager's lifetime. After editing your shell configuration, use **Settings → Git → Advanced → Reload with new environment variables**, or restart Obsidian. To opt out, turn off **Import shell environment** in Advanced; the toggle reloads Git automatically.

**Additional environment variables** override imported values. **Additional PATH environment variable paths** are prepended to the inherited/imported PATH, unless you explicitly replace PATH in Additional environment variables. Enter literal values: no `export`, surrounding quotes, `$HOME`, or `~` expansion.

Import has a 10-second timeout. If startup fails, takes too long, or the shell is unsupported, the plugin reports the problem and uses Obsidian's inherited environment with your explicit overrides. Shell startup runs without a terminal: keep password prompts, automatic terminal sessions, and other terminal-only startup commands guarded. Shell scripts can check `OBSIDIAN_GIT_RESOLVING_ENVIRONMENT=1` to skip such commands. Aliases, functions, prompt hooks (including per-directory environment activation), and terminal-only pinentry are not imported. Sandbox restrictions such as Flatpak's access to host executables still apply.

# macOS

## HTTPS

Run the following to use the macOS keychain to store your credentials.

```bash
git config --global credential.helper osxkeychain
```

You have to do one authentication action (clone/pull/push) after setting the helper in the terminal. After that you should be able to clone/pull/push in Obsidian without any issues.

## SSH

Remember you still have to setup ssh correctly, like adding your SSH key to the `ssh-agent`. GitHub provides a great documentation on how to [generate a new SSH key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent?platform=mac#generating-a-new-ssh-key) and then on how to [add the SSH key to your ssh-agent](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent?platform=mac#adding-your-ssh-key-to-the-ssh-agent).

### Third-party SSH agents and commit signing

With SSH commit signing (`gpg.format=ssh`), Git normally invokes `ssh-keygen`. Its agent socket comes from `SSH_AUTH_SOCK`; an `IdentityAgent` entry in `~/.ssh/config` configures SSH authentication rather than `ssh-keygen` signing. Shell import can supply the socket if you export it in your shell startup configuration.

Alternatively, set it explicitly in **Advanced → Additional environment variables**, for example for Bitwarden's macOS `.dmg` installation:

```text
SSH_AUTH_SOCK=/Users/yourname/.bitwarden-ssh-agent.sock
```

Use the actual absolute socket path for your agent. Bitwarden's App Store installation uses `/Users/yourname/Library/Containers/com.bitwarden.desktop/Data/.bitwarden-ssh-agent.sock`. See [Bitwarden's SSH agent documentation](https://bitwarden.com/help/ssh-agent/) for current paths. Click **Reload with new environment variables** and try committing again. `git log -1 --show-signature` displays the result; local verification of SSH signatures also requires a configured `gpg.ssh.allowedSignersFile`.

# Windows

## HTTPS

Ensure you are using Git 2.29 or higher and you are using Git Credential Manager as a credential helper.
You can verify this by executing the following snippet in a terminal, preferably in the directory where your vault/repository is located. It should output `manager`.

```bash
git config credential.helper
```

If this doesn't output `manager`, please run `git config set credential.helper manager`
Just execute any authentication command like push/pull/clone and a pop window should come up, allowing your to sign in.

Alternatively, you can also leave that setting empty and always provide the username and password manually via the prompted modal in Obsidian. All available credential helpers are listed [here](https://git-scm.com/doc/credential-helpers).,

## SSH

Remember you still have to setup ssh correctly, like adding your SSH key to the `ssh-agent`. GitHub provides a great documentation on how to [generate a new SSH key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent?platform=windows#generating-a-new-ssh-key) and then on how to [add the SSH key to your ssh-agent](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent?platform=windows#adding-your-ssh-key-to-the-ssh-agent).

# Linux

## HTTPS

### Storing

To securely store the username and password permanently without having to reenter it all the time you can use Git's [Credential Helper](https://git-scm.com/book/en/v2/Git-Tools-Credential-Storage). `libsecret` stores the password in a secure place. On GNOME it's backed up by [GNOME Keyring](https://wiki.gnome.org/Projects/GnomeKeyring/) and on KDE by [KDE Wallet](https://wiki.archlinux.org/title/KDE_Wallet).
To set `libsecret` as your credential helper execute the following in the terminal from the directory of your vault/repository. You can also add the `--global` flag to set that setting for all other repositories on your device, too.

```bash
git config credential.helper libsecret
```

You have to do one authentication action (clone/pull/push) after setting the helper in the terminal. After that you should be able to clone/pull/push in Obsidian without any issues.

In case you get the message `git: 'credential-libsecret' is not a git command`, libsecret is not installed on your system. You may have to install it by yourself.
Here is an example for Ubuntu.

```bash
sudo apt install libsecret-1-0 libsecret-1-dev make gcc

sudo make --directory=/usr/share/doc/git/contrib/credential/libsecret

# NOTE: This changes your global config, in case you don't want that you can omit the `--global` and execute it in your existing git repository.
git config --global credential.helper \
   /usr/share/doc/git/contrib/credential/libsecret/git-credential-libsecret

```

### SSH_PASS Tools

When Git is not connected to any terminal, so you can't enter your username/password in the terminal, it relies on the `GIT_ASKPASS`/`SSH_ASKPASS` environment variable to provide an interface to the user to enter those values.

#### Native SSH_ASKPASS

In case you don't want to store it permanently you can install `ksshaskpass` (it's preinstalled on KDE systems) and set it as binary to ask for the password.

To use `ksshaskpass` in Obsidian as the tool for `SSH_ASKPASS` add the following line to the "Additional Environment Variables" in the plugin's settings in the "Advanced" section.

```
SSH_ASKPASS=ksshaskpass
```

You should get a new window to enter your username/password when using a Git action needing authentication now.

#### SSH_PASS integrated in Obsidian

If no other `SSH_ASKPASS` program is set, the plugin provides an integrated script that opens a modal in Obsidian whenever Git asks for a username, password, or SSH passphrase. The script requires `curl` to be available in the Git process's `PATH`.

## SSH

With one of the above [[#SSH_PASS Tools]] installed to enter your passphrase, you can use ssh with a passphrase. Remember you still have to setup ssh correctly, like adding your SSH key to the `ssh-agent`. GitHub provides a great documentation on how to [generate a new SSH key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent?platform=linux#generating-a-new-ssh-key) and then on how to [add the SSH key to your ssh-agent](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent?platform=linuxu#adding-your-ssh-key-to-the-ssh-agent).
