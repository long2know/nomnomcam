using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Diary.Migrations
{
    public partial class KeptMealPhotos : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "diary_meal_photos",
                columns: table => new
                {
                    owner_id = table.Column<string>(type: "TEXT", nullable: false),
                    meal_id = table.Column<string>(type: "TEXT", nullable: false),
                    jpeg_data = table.Column<byte[]>(type: "BLOB", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_diary_meal_photos", x => new { x.owner_id, x.meal_id });
                    table.CheckConstraint("CK_diary_meal_photos_jpeg_size", "length(jpeg_data) BETWEEN 1 AND 2097152");
                    table.ForeignKey(
                        name: "FK_diary_meal_photos_diary_meals_owner_id_meal_id",
                        columns: x => new { x.owner_id, x.meal_id },
                        principalTable: "diary_meals",
                        principalColumns: new[] { "owner_id", "id" },
                        onDelete: ReferentialAction.Cascade);
                });
        }

        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(name: "diary_meal_photos");
        }
    }
}
