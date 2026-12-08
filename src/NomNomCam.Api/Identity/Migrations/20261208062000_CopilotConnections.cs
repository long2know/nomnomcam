using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Identity.Migrations;

[DbContext(typeof(IdentityDbContext))]
[Migration("20261208062000_CopilotConnections")]
public sealed class CopilotConnections : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.CreateTable(
            name: "copilot_connections",
            columns: table => new
            {
                account_id = table.Column<string>(type: "TEXT", nullable: false),
                client_id = table.Column<string>(type: "TEXT", nullable: false),
                revision = table.Column<string>(type: "TEXT", nullable: false),
                protected_access = table.Column<string>(type: "TEXT", nullable: true),
                protected_refresh = table.Column<string>(type: "TEXT", nullable: true),
                access_expires_at = table.Column<long>(type: "INTEGER", nullable: false),
                refresh_expires_at = table.Column<long>(type: "INTEGER", nullable: false),
                refresh_after = table.Column<long>(type: "INTEGER", nullable: false),
                reconnect_reason = table.Column<string>(type: "TEXT", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_copilot_connections", row => row.account_id);
                table.ForeignKey("FK_copilot_connections_accounts_account_id", row => row.account_id,
                    "accounts", "id", onDelete: ReferentialAction.Cascade);
            });

        migrationBuilder.CreateTable(
            name: "copilot_device_authorizations",
            columns: table => new
            {
                account_id = table.Column<string>(type: "TEXT", nullable: false),
                session_id = table.Column<string>(type: "TEXT", nullable: false),
                client_id = table.Column<string>(type: "TEXT", nullable: false),
                revision = table.Column<string>(type: "TEXT", nullable: false),
                protected_device_code = table.Column<string>(type: "TEXT", nullable: true),
                protected_user_code = table.Column<string>(type: "TEXT", nullable: true),
                expires_at = table.Column<long>(type: "INTEGER", nullable: false),
                poll_after = table.Column<long>(type: "INTEGER", nullable: false),
                interval_seconds = table.Column<int>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_copilot_device_authorizations", row => row.account_id);
                table.ForeignKey("FK_copilot_device_authorizations_accounts_account_id", row => row.account_id,
                    "accounts", "id", onDelete: ReferentialAction.Cascade);
                table.ForeignKey("FK_copilot_device_authorizations_auth_sessions_session_id", row => row.session_id,
                    "auth_sessions", "id", onDelete: ReferentialAction.Cascade);
            });

        migrationBuilder.CreateIndex("IX_copilot_device_authorizations_expires_at", "copilot_device_authorizations", "expires_at");
        migrationBuilder.CreateIndex("IX_copilot_device_authorizations_session_id", "copilot_device_authorizations", "session_id");
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropTable("copilot_device_authorizations");
        migrationBuilder.DropTable("copilot_connections");
    }
}
