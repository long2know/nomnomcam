using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace NomNomCam.Api.Diary.Migrations
{
    /// <inheritdoc />
    public partial class PartialMealNutrition : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AlterColumn<long>(
                name: "protein_mg",
                table: "diary_meals",
                type: "INTEGER",
                nullable: true,
                oldClrType: typeof(long),
                oldType: "INTEGER");

            migrationBuilder.AlterColumn<long>(
                name: "kcal_milli",
                table: "diary_meals",
                type: "INTEGER",
                nullable: true,
                oldClrType: typeof(long),
                oldType: "INTEGER");

            migrationBuilder.AlterColumn<long>(
                name: "fat_mg",
                table: "diary_meals",
                type: "INTEGER",
                nullable: true,
                oldClrType: typeof(long),
                oldType: "INTEGER");

            migrationBuilder.AlterColumn<long>(
                name: "carbs_mg",
                table: "diary_meals",
                type: "INTEGER",
                nullable: true,
                oldClrType: typeof(long),
                oldType: "INTEGER");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            // The previous schema cannot represent unknowns. Refuse a lossy downgrade.
            migrationBuilder.Sql("""
                CREATE TEMP TABLE partial_meal_downgrade_guard (invalid INTEGER CHECK (invalid = 0));
                INSERT INTO partial_meal_downgrade_guard SELECT 1 FROM diary_meals
                    WHERE kcal_milli IS NULL OR carbs_mg IS NULL OR protein_mg IS NULL OR fat_mg IS NULL LIMIT 1;
                DROP TABLE partial_meal_downgrade_guard;
                """);
            migrationBuilder.AlterColumn<long>(
                name: "protein_mg",
                table: "diary_meals",
                type: "INTEGER",
                nullable: false,
                oldClrType: typeof(long),
                oldType: "INTEGER",
                oldNullable: true);

            migrationBuilder.AlterColumn<long>(
                name: "kcal_milli",
                table: "diary_meals",
                type: "INTEGER",
                nullable: false,
                oldClrType: typeof(long),
                oldType: "INTEGER",
                oldNullable: true);

            migrationBuilder.AlterColumn<long>(
                name: "fat_mg",
                table: "diary_meals",
                type: "INTEGER",
                nullable: false,
                oldClrType: typeof(long),
                oldType: "INTEGER",
                oldNullable: true);

            migrationBuilder.AlterColumn<long>(
                name: "carbs_mg",
                table: "diary_meals",
                type: "INTEGER",
                nullable: false,
                oldClrType: typeof(long),
                oldType: "INTEGER",
                oldNullable: true);
        }
    }
}
