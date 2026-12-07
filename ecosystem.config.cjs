module.exports = {
  apps: [
    {
      name: "cg-delphi-miner",
      script: "dist/src/index.js",
      cwd: "/root/delphi-evidence-agent",
      interpreter: "node",
      env: {
        NODE_ENV: "production",
        // uiV2Enabled() reads process.env directly — pm2 must inject the flag.
        UI_REDESIGN_ENABLED: "true",
      },
      max_memory_restart: "900M",
      restart_delay: 5000,
      kill_timeout: 5000,
      autorestart: true,
      out_file: "/root/delphi-evidence-agent/logs/out.log",
      error_file: "/root/delphi-evidence-agent/logs/err.log",
      merge_logs: true,
      time: true,
    },
    {
      // Public hackathon hub + private Delphi dashboard — separate low-priority
      // process so the miner ALWAYS wins CPU/RAM. Binds 127.0.0.1:3847 only;
      // Caddy terminates TLS for hackathon.creativegrace.tech.
      name: "cg-hackathon-ui",
      script: "/usr/bin/nice",
      args: "-n 15 /usr/bin/node /root/delphi-evidence-agent/dist/src/web/server.js",
      cwd: "/root/delphi-evidence-agent",
      interpreter: "none",
      env: {
        NODE_ENV: "production",
        UI_PORT: "3847",
        // Concordium Trusted Agents — Agent #1851 on testnet <12802,0>.
        CONCORDIUM_NETWORK: "testnet",
        CONCORDIUM_OWNER_ACCOUNT:
          "3sMinES7P6Vh87WbaaM3UgWVuMgQpiLTPyb1ntcF8nUfvPeBzy",
        CONCORDIUM_AGENT_BADGE: "JyP9V11Lg7nmAr7pd1FjR",
        CONCORDIUM_AGENT_TOKEN_ID: "1851",
        CONCORDIUM_CARD_PATH:
          "/root/delphi-evidence-agent/concordium-agent-card.json",
      },
      max_memory_restart: "256M",
      restart_delay: 10000,
      kill_timeout: 5000,
      autorestart: true,
      out_file: "/root/delphi-evidence-agent/logs/ui-out.log",
      error_file: "/root/delphi-evidence-agent/logs/ui-err.log",
      merge_logs: true,
      time: true,
    },
  ],
};
