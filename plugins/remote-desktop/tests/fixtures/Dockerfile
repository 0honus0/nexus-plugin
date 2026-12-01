FROM debian:bookworm-slim
ENV LANG=C.UTF-8
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    xrdp xorgxrdp tigervnc-standalone-server xterm xauth x11-xserver-utils xclip dbus-x11 python3-tk \
    && rm -r /var/lib/apt/lists
RUN useradd -m -s /bin/bash desktop \
    && echo 'desktop:nexus-local-fixture' | chpasswd \
    && printf '%s\n' '#!/bin/sh' "exec xterm -title Nexus-RDP-fixture -u8 -xrm 'XTerm*selectToClipboard: true'" >/home/desktop/.xsession \
    && chown desktop:desktop /home/desktop/.xsession \
    && chmod 755 /home/desktop/.xsession
COPY start.sh /start.sh
COPY clipboard-target.py /clipboard-target.py
CMD ["sh", "/start.sh"]
