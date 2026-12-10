{
  description = "Workout MCP development environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    flake-parts.url = "github:hercules-ci/flake-parts";
    process-compose-flake.url = "github:Platonic-Systems/process-compose-flake";
    services-flake.url = "github:juspay/services-flake";
  };

  outputs =
    inputs:
    inputs.flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [ "aarch64-darwin" ];
      imports = [ inputs.process-compose-flake.flakeModule ];

      perSystem =
        { config, self', pkgs, ... }:
        {
          # `nix run .#db` (or `db` inside the dev shell) runs the project PostgreSQL
          # server under process-compose. All worktrees share the cluster in the main
          # checkout: the pre-hook changes into it, so the relative paths below
          # resolve there regardless of which worktree invoked the command.
          process-compose."db" = {
            imports = [ inputs.services-flake.processComposeModules.default ];

            cli.preHook = ''
              common_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
              cd "$common_dir/.."
            '';
            # Control the detached instance through a project-local socket rather than
            # process-compose's default TCP port 8080.
            # Don't load the project .env (application credentials) into PostgreSQL.
            cli.environment.PC_DISABLE_DOTENV = true;
            cli.options = {
              no-server = false;
              use-uds = true;
              unix-socket = ".local/process-compose-db.sock";
            };

            services.postgres."pg" = {
              enable = true;
              package = pkgs.postgresql_18;
              dataDir = ".local/postgres";
              socketDir = ".local/run";
              listen_addresses = "127.0.0.1";
              port = 55432;
              settings = {
                # Keep the cluster's existing authentication: trust over the Unix
                # socket, scram-sha-256 over loopback TCP. The module default would
                # trust TCP connections too.
                hba_file = "${pkgs.writeText "pg_hba.conf" ''
                  local   all             all                                     trust
                  host    all             all             127.0.0.1/32            scram-sha-256
                  host    all             all             ::1/128                 scram-sha-256
                  local   replication     all                                     trust
                  host    replication     all             127.0.0.1/32            scram-sha-256
                  host    replication     all             ::1/128                 scram-sha-256
                ''}";
                # services-flake regenerates postgresql.conf on every start; carry over
                # the non-default values initdb originally wrote.
                timezone = "America/Indiana/Indianapolis";
                log_timezone = "America/Indiana/Indianapolis";
                datestyle = "iso, mdy";
                lc_messages = "C";
                lc_monetary = "C";
                lc_numeric = "C";
                lc_time = "C";
                default_text_search_config = "pg_catalog.english";
              };
            };
            settings.processes."pg".log_location = ".local/postgres.log";
          };

          devShells.default = pkgs.mkShell {
            packages = [
              pkgs.git
              pkgs.nodejs_24
              config.process-compose."db".services.postgres."pg".package
              self'.packages.db
            ];
          };
        };
    };
}
