FROM registry.ddbuild.io/images/benchmarking-platform-tools-ubuntu:latest

ENV NVM_DIR /usr/local/nvm

RUN wget -O sirun.tar.gz https://github.com/DataDog/sirun/releases/download/v0.1.11/sirun-v0.1.11-x86_64-unknown-linux-musl.tar.gz \
    && tar -xzf sirun.tar.gz \
    && rm sirun.tar.gz \
    && mv sirun /usr/bin/sirun

RUN mkdir -p /usr/local/nvm \
    && wget -q -O - https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.3/install.sh | bash \
    && . $NVM_DIR/nvm.sh \
    && nvm install --no-progress 18 \
    && nvm install --no-progress 20 \
    && nvm install --no-progress 22 \
    && nvm install --no-progress 24 \
    && nvm install --no-progress 25 \
    && nvm install --no-progress 26 \
    && nvm alias default 18 \
    && nvm use 18
