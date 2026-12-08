using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Diary.Migrations
{
    /// <inheritdoc />
    public partial class MealPhotoEmbeddings : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "diary_meal_photo_embeddings",
                columns: table => new
                {
                    owner_id = table.Column<string>(type: "TEXT", nullable: false),
                    meal_id = table.Column<string>(type: "TEXT", nullable: false),
                    model_version = table.Column<string>(type: "TEXT", nullable: false),
                    vector = table.Column<byte[]>(type: "BLOB", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_diary_meal_photo_embeddings", x => new { x.owner_id, x.meal_id });
                    table.CheckConstraint("CK_diary_meal_photo_embeddings_vector_size", "length(vector) BETWEEN 4 AND 8192 AND length(vector) % 4 = 0");
                    table.ForeignKey(
                        name: "FK_diary_meal_photo_embeddings_diary_meal_photos_owner_id_meal_id",
                        columns: x => new { x.owner_id, x.meal_id },
                        principalTable: "diary_meal_photos",
                        principalColumns: new[] { "owner_id", "meal_id" },
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_diary_meal_photo_embeddings_owner_id_model_version",
                table: "diary_meal_photo_embeddings",
                columns: new[] { "owner_id", "model_version" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "diary_meal_photo_embeddings");
        }
    }
}
