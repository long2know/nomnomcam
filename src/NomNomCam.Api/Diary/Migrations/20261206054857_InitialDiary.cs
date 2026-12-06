using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Diary.Migrations
{
    /// <inheritdoc />
    public partial class InitialDiary : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "diary_confirmations",
                columns: table => new
                {
                    owner_id = table.Column<string>(type: "TEXT", nullable: false),
                    draft_id = table.Column<string>(type: "TEXT", nullable: false),
                    revision = table.Column<int>(type: "INTEGER", nullable: false),
                    meal_id = table.Column<string>(type: "TEXT", nullable: false),
                    meal_version = table.Column<int>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_diary_confirmations", x => new { x.owner_id, x.draft_id });
                    table.ForeignKey(
                        name: "FK_diary_confirmations_accounts_owner_id",
                        column: x => x.owner_id,
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "diary_meals",
                columns: table => new
                {
                    owner_id = table.Column<string>(type: "TEXT", nullable: false),
                    id = table.Column<string>(type: "TEXT", nullable: false),
                    version = table.Column<int>(type: "INTEGER", nullable: false),
                    confirmed_at_utc_ticks = table.Column<long>(type: "INTEGER", nullable: false),
                    document_json = table.Column<string>(type: "TEXT", nullable: false),
                    title = table.Column<string>(type: "TEXT", nullable: false),
                    eaten_at_utc_ticks = table.Column<long>(type: "INTEGER", nullable: false),
                    entry_time_zone = table.Column<string>(type: "TEXT", nullable: false),
                    diary_date = table.Column<DateOnly>(type: "TEXT", nullable: false),
                    kcal_milli = table.Column<long>(type: "INTEGER", nullable: false),
                    carbs_mg = table.Column<long>(type: "INTEGER", nullable: false),
                    protein_mg = table.Column<long>(type: "INTEGER", nullable: false),
                    fat_mg = table.Column<long>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_diary_meals", x => new { x.owner_id, x.id });
                    table.ForeignKey(
                        name: "FK_diary_meals_accounts_owner_id",
                        column: x => x.owner_id,
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "diary_confirmation_receipts",
                columns: table => new
                {
                    owner_id = table.Column<string>(type: "TEXT", nullable: false),
                    key = table.Column<string>(type: "TEXT", nullable: false),
                    draft_id = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_diary_confirmation_receipts", x => new { x.owner_id, x.key });
                    table.ForeignKey(
                        name: "FK_diary_confirmation_receipts_accounts_owner_id",
                        column: x => x.owner_id,
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "FK_diary_confirmation_receipts_diary_confirmations_owner_id_draft_id",
                        columns: x => new { x.owner_id, x.draft_id },
                        principalTable: "diary_confirmations",
                        principalColumns: new[] { "owner_id", "draft_id" },
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "diary_drafts",
                columns: table => new
                {
                    owner_id = table.Column<string>(type: "TEXT", nullable: false),
                    id = table.Column<string>(type: "TEXT", nullable: false),
                    revision = table.Column<int>(type: "INTEGER", nullable: false),
                    expires_at_utc_ticks = table.Column<long>(type: "INTEGER", nullable: false),
                    correction_meal_id = table.Column<string>(type: "TEXT", nullable: true),
                    correction_meal_version = table.Column<int>(type: "INTEGER", nullable: true),
                    document_json = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_diary_drafts", x => new { x.owner_id, x.id });
                    table.ForeignKey(
                        name: "FK_diary_drafts_accounts_owner_id",
                        column: x => x.owner_id,
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "FK_diary_drafts_diary_meals_owner_id_correction_meal_id",
                        columns: x => new { x.owner_id, x.correction_meal_id },
                        principalTable: "diary_meals",
                        principalColumns: new[] { "owner_id", "id" },
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_diary_confirmation_receipts_owner_id_draft_id",
                table: "diary_confirmation_receipts",
                columns: new[] { "owner_id", "draft_id" });

            migrationBuilder.CreateIndex(
                name: "IX_diary_drafts_expires_at_utc_ticks",
                table: "diary_drafts",
                column: "expires_at_utc_ticks");

            migrationBuilder.CreateIndex(
                name: "IX_diary_drafts_owner_id_correction_meal_id",
                table: "diary_drafts",
                columns: new[] { "owner_id", "correction_meal_id" });

            migrationBuilder.CreateIndex(
                name: "IX_diary_meals_owner_id_diary_date_eaten_at_utc_ticks_id",
                table: "diary_meals",
                columns: new[] { "owner_id", "diary_date", "eaten_at_utc_ticks", "id" },
                descending: new[] { false, true, true, true });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "diary_confirmation_receipts");

            migrationBuilder.DropTable(
                name: "diary_drafts");

            migrationBuilder.DropTable(
                name: "diary_confirmations");

            migrationBuilder.DropTable(
                name: "diary_meals");
        }
    }
}
