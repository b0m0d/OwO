"use strict";

const { randomUUID } = require("node:crypto");

class MobileDirectoryConnection {
  constructor({ request, id, name, origin }) {
    this.request = request;
    this.presence = { id, lease: randomUUID(), name: name.slice(0, 64), origin };
    this.closed = false;
    this.online = false;
  }

  start() {
    const publish = () => {
      if (this.closed) return;
      this.publishing = this.request("desktop/native/presence", "POST", this.presence)
        .then(({ status }) => { this.online = !this.closed && status === "ready"; })
        .catch(() => { this.online = false; })
        .finally(() => {
          if (!this.closed) {
            this.timer = setTimeout(publish, 15_000);
            this.timer.unref?.();
          }
        });
    };
    publish();
  }

  async stop() {
    this.closed = true;
    this.online = false;
    clearTimeout(this.timer);
    const { id, lease } = this.presence;
    await this.publishing;
    await this.request("desktop/native/presence", "DELETE", { id, lease });
  }

  async authorize(access) {
    const { id, lease } = this.presence;
    if (this.closed) return { status: "denied" };
    const result = await this.request("desktop/native/validate", "POST", { id, lease, access });
    return this.closed ? { status: "denied" } : result;
  }
}

module.exports = { MobileDirectoryConnection };
