using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Identity.Migrations
{
    /// <inheritdoc />
    public partial class InitialIdentity : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "accounts",
                columns: table => new
                {
                    id = table.Column<string>(type: "TEXT", nullable: false),
                    email_digest = table.Column<string>(type: "TEXT", nullable: false),
                    time_zone = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_accounts", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "auth_sessions",
                columns: table => new
                {
                    id = table.Column<string>(type: "TEXT", nullable: false),
                    client_digest = table.Column<string>(type: "TEXT", nullable: false),
                    account_id = table.Column<string>(type: "TEXT", nullable: false),
                    expires_at = table.Column<long>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_auth_sessions", x => x.id);
                    table.ForeignKey(
                        name: "FK_auth_sessions_accounts_account_id",
                        column: x => x.account_id,
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "auth_challenges",
                columns: table => new
                {
                    id = table.Column<string>(type: "TEXT", nullable: false),
                    email_digest = table.Column<string>(type: "TEXT", nullable: true),
                    client_digest = table.Column<string>(type: "TEXT", nullable: false),
                    network_digest = table.Column<string>(type: "TEXT", nullable: false),
                    account_id = table.Column<string>(type: "TEXT", nullable: true),
                    session_id = table.Column<string>(type: "TEXT", nullable: true),
                    purpose = table.Column<int>(type: "INTEGER", nullable: false),
                    code_digest = table.Column<byte[]>(type: "BLOB", nullable: true),
                    created_at = table.Column<long>(type: "INTEGER", nullable: false),
                    expires_at = table.Column<long>(type: "INTEGER", nullable: false),
                    attempts = table.Column<int>(type: "INTEGER", nullable: false),
                    delivered = table.Column<bool>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_auth_challenges", x => x.id);
                    table.ForeignKey(
                        name: "FK_auth_challenges_accounts_account_id",
                        column: x => x.account_id,
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.SetNull);
                    table.ForeignKey(
                        name: "FK_auth_challenges_auth_sessions_session_id",
                        column: x => x.session_id,
                        principalTable: "auth_sessions",
                        principalColumn: "id",
                        onDelete: ReferentialAction.SetNull);
                });

            migrationBuilder.CreateIndex(
                name: "IX_accounts_email_digest",
                table: "accounts",
                column: "email_digest",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_auth_challenges_account_id",
                table: "auth_challenges",
                column: "account_id");

            migrationBuilder.CreateIndex(
                name: "IX_auth_challenges_client_digest_created_at",
                table: "auth_challenges",
                columns: new[] { "client_digest", "created_at" });

            migrationBuilder.CreateIndex(
                name: "IX_auth_challenges_created_at",
                table: "auth_challenges",
                column: "created_at");

            migrationBuilder.CreateIndex(
                name: "IX_auth_challenges_email_digest_created_at",
                table: "auth_challenges",
                columns: new[] { "email_digest", "created_at" });

            migrationBuilder.CreateIndex(
                name: "IX_auth_challenges_network_digest_created_at",
                table: "auth_challenges",
                columns: new[] { "network_digest", "created_at" });

            migrationBuilder.CreateIndex(
                name: "IX_auth_challenges_session_id",
                table: "auth_challenges",
                column: "session_id");

            migrationBuilder.CreateIndex(
                name: "IX_auth_sessions_account_id",
                table: "auth_sessions",
                column: "account_id");

            migrationBuilder.CreateIndex(
                name: "IX_auth_sessions_expires_at",
                table: "auth_sessions",
                column: "expires_at");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "auth_challenges");

            migrationBuilder.DropTable(
                name: "auth_sessions");

            migrationBuilder.DropTable(
                name: "accounts");
        }
    }
}
