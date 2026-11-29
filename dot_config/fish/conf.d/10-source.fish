# 固定的 env vars
# 注意：动态变化的环境变量应由 mise or fnox 管理
# 据说在 config.fish 里用 -Ux 才是标准做法
set -Ux HOMEBREW_CASK_OPTS "--appdir=$HOME/Applications"
set -Ux TERM "xterm-256color" # ghostty
set -Ux PNPM_HOME $HOME/Library/pnpm
set -Ux EDITOR fresh
set -Ux PRIVCONF_DIR $HOME/.local/share/chezmoi/dot_config/privconf
set -Ux MISE_MINIMUM_RELEASE_AGE 0

# Opencode Openchamber 
# 改成 openchamber 自己托管 opencode，好处是可以使用更多 openchamber 提供的功能
# set -Ux OPENCODE_PASSWORD nebula
# set -Ux OPENCODE_PORT 34568
# set -Ux OPENCODE_SKIP_START true
set -Ux OPENCHAMBER_HOST 0.0.0.0
set -Ux OPENCHAMBER_UI_PASSWORD nebula
set -Ux OPENCODE_DISABLE_MODELS_FETCH 1  # models.dev 拉取要 4s+，超时会 503，直接用本地缓存
set -Ux OPENCHAMBER_FS_UPLOAD_MAX_BYTES 1073741824  # 1GB

# PATH 注意因为是 prepend，在后面的反而优先级更高。
# 对已存在于 PATH 的目录，需要加 -m 才会被挪到更前面。
fish_add_path -U /opt/homebrew/bin
fish_add_path -U $HOME/.cargo/bin
fish_add_path -U $HOME/.moon/bin
fish_add_path -U $PNPM_HOME
fish_add_path -U $PNPM_HOME/bin
fish_add_path -U -m $HOME/.local/bin
fish_add_path -U -m $HOME/.local/bin/scripts

# linuxbrew
if test -x /home/linuxbrew/.linuxbrew/bin/brew
    eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv fish)"
end

# mise
# 为了避免可能存在的激活时序问题，直接在这里手动激活
set -gx MISE_FISH_AUTO_ACTIVATE 0
mise activate fish | source

# zoxide
if type -q zoxide
  zoxide init fish | source
end

# pitchfork
if type -q pitchfork
  pitchfork activate fish | source
end

# fnox
if type -q fnox
  fnox activate fish | source
end

# 注意：后面与具体项目相关的开发工具优先用 mise 来安装。

# 本地回环不走代理。
# WSL 会从 Windows 的代理设置自动生成 no_proxy，但里面用的是 `127.*` 这类
# glob 写法，curl / Node 都不认，于是发往 127.0.0.1 和 0.0.0.0 的请求也会
# 被塞给代理，本机服务（opencode serve --service、openchamber 等）的健康
# 探测因此失败。这里补字面条目，不要用通配符。
set -l _np $NO_PROXY
if test -z "$_np"
    set _np $no_proxy
end
set -gx NO_PROXY "127.0.0.1,localhost,::1,0.0.0.0,$_np"
set -gx no_proxy "$NO_PROXY"
