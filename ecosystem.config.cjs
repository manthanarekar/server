// PM2 ecosystem config
// Usage:
//   pm2 start ecosystem.config.cjs
//   pm2 save
//   pm2 startup   ← makes it auto-start on server reboot

module.exports = {
  apps: [
    {
      name:         'wati-alt',
      script:       'server.js',
      interpreter:  'node',
      cwd:          __dirname,

      // Auto-restart if it crashes
      autorestart:  true,
      restart_delay: 4000,
      max_restarts:  10,

      // Environment variables
      env: {
        NODE_ENV:     'production',
        PORT:         12345,
      },

      // Logging
      out_file:  './logs/out.log',
      error_file: './logs/error.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      merge_logs: true,
    },
  ],
};
