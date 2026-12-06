using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Identity.Migrations
{
    public partial class AccountDeletionTombstones : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "account_deletions",
                columns: table => new
                {
                    account_id = table.Column<string>(type: "TEXT", nullable: false),
                    deleted_at_unix_ms = table.Column<long>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_account_deletions", x => x.account_id);
                    table.CheckConstraint("CK_account_deletions_deleted_at_unix_ms", "deleted_at_unix_ms > 0");
                });

            migrationBuilder.CreateIndex(
                name: "IX_account_deletions_deleted_at_unix_ms",
                table: "account_deletions",
                column: "deleted_at_unix_ms");
        }

        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(name: "account_deletions");
        }
    }
}
