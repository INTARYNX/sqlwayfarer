-- The shop as it was one release ago: what the Compare tab finds different.
ALTER TABLE Sales.Customers DROP CONSTRAINT DF_Customers_CreditLimit;
ALTER TABLE Sales.Customers DROP COLUMN CreditLimit;
DROP INDEX IX_OrderLines_OrderID ON Sales.OrderLines;
DROP VIEW Billing.UnpaidInvoices;
GO
ALTER TABLE Catalog.Products ALTER COLUMN Name nvarchar(60) NOT NULL;
GO
ALTER PROCEDURE Sales.CancelOrder @OrderID int AS
BEGIN
    SET NOCOUNT ON;
    UPDATE Sales.Orders SET Status = 'cancelled' WHERE OrderID = @OrderID;
END
GO
