# Muse Clone — Sandbox Execution Plane image.
#
# Hardening contract (docker-compose.yml):
#   read_only: true rootfs, cap_drop: [ALL], no-new-privileges:true,
#   pids_limit: 256, mem_limit: 1g, user 1000:1000, ZERO exposed ports,
#   ZERO secret environment variables.
#
# hatch-execd listens ONLY on the UDS /run/hatch/execd/execd.sock (0660).

FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash git curl jq ripgrep procps ca-certificates coreutils passwd \
 && rm -rf /var/lib/apt/lists/*

# Non-root runtime user (UID/GID 1000)
RUN groupadd --gid 1000 hatch \
 && useradd --uid 1000 --gid hatch --home-dir /home/hatch --shell /bin/bash hatch

# Read-only, executable-only tool binaries
COPY bin/hatch-execd.py   /opt/hatch/bin/hatch-execd.py
COPY bin/hatch-git-guard  /opt/hatch/bin/hatch-git-guard
COPY bin/entrypoint.sh    /opt/hatch/bin/entrypoint.sh
COPY bin/healthcheck.py   /opt/hatch/bin/healthcheck.py
RUN chmod 0555 /opt/hatch/bin/hatch-execd.py /opt/hatch/bin/hatch-git-guard \
               /opt/hatch/bin/entrypoint.sh /opt/hatch/bin/healthcheck.py \
 && chmod 0444 /opt/hatch/bin/hatch-execd.py /opt/hatch/bin/healthcheck.py \
 && ln -sf /opt/hatch/bin/hatch-git-guard /opt/hatch/bin/git

# Runtime environment — set AFTER build steps (build-time package scripts
# need /usr/sbin, which this hardened runtime PATH omits on purpose).
# /etc/profile.d snippet keeps the guard FIRST even for login shells
# (`bash -lc` re-reads /etc/profile which would otherwise clobber PATH).
RUN printf '%s\n' 'PATH="/opt/hatch/bin:$PATH"' 'export PATH' > /etc/profile.d/00-hatch-path.sh

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HATCH_EXECD_SOCK=/run/hatch/execd/execd.sock \
    HATCH_RESUME_DIR=/run/hatch/resume \
    HATCH_HOME_DIR=/home/hatch \
    HATCH_VOLATILE_DIR=/tmp/sessions \
    PATH=/opt/hatch/bin:/usr/local/bin:/usr/bin:/bin

# Writable mount points (volumes/tmpfs are provided by compose at runtime)
RUN mkdir -p /home/hatch /run/hatch/execd /run/hatch/resume /tmp/sessions \
 && chown -R hatch:hatch /home/hatch /run/hatch /tmp/sessions

USER 1000:1000

HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=5 \
  CMD ["python3", "/opt/hatch/bin/healthcheck.py"]

ENTRYPOINT ["/bin/bash", "/opt/hatch/bin/entrypoint.sh"]
